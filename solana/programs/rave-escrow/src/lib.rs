//! Rave Republic room escrow (devnet first).
//!
//! Custody model
//! -------------
//! * One `Room` PDA per `(room_id, mint)`, owned by the program.
//! * One vault token account per room, authority = the room PDA, so only this
//!   program can move funds out of it.
//! * One `Deposit` PDA per `(room, player, operation_id)`. The PDA address is
//!   the idempotency key: replaying the same operation id cannot create a
//!   second deposit or a second refund.
//!
//! Lifecycle
//! ---------
//! `create_room` -> `open_vault` -> `deposit`* -> `lock_room`
//!   -> `release`* (pay winners, exact SPL amounts)
//!   -> `refund`*  (return a deposit, self-service before lock, admin after)
//!   -> `close_room` (only when the vault is empty and accounting balances)
//!
//! Invariants enforced on chain
//! ----------------------------
//! * Deposits only while the room is open, only the exact approved mint, only
//!   the exact entry amount, and only from a token account the signer owns.
//! * Refunds only to the depositor's own token account, never twice.
//! * Releases only while locked, only by the settlement authority, never more
//!   than the vault holds, and never more than was deposited in total.
//! * A room can be closed only when `released + refunded == deposited` and the
//!   vault balance is zero, so no player funds can be stranded silently.
//!
//! This program never mints, never wraps SOL, and never touches a mint other
//! than the one recorded at room creation.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{CloseAccount, Mint, TokenAccount, TokenInterface, TransferChecked};
mod exact_token;
use exact_token as token;

pub mod credit;
pub use credit::*;

declare_id!("8aeDaW71vayy7maEf5BLrvW3BUNz4R3SvWzcXgfDNERF");

/// A room that is accepting deposits.
pub const ROOM_OPEN: u8 = 0;
/// A room whose match has started; deposits stop, admin refunds still allowed.
pub const ROOM_LOCKED: u8 = 1;
/// A room whose vault is closed and accounting is balanced.
pub const ROOM_CLOSED: u8 = 2;

pub const DEPOSIT_HELD: u8 = 0;
pub const DEPOSIT_REFUNDED: u8 = 1;
pub const DEPOSIT_SETTLED: u8 = 2;

/// payout-fee-v1: floor(gross * 30 / 10_000), without u64 overflow.
pub fn payout_fee(gross: u64) -> u64 {
    ((gross as u128 * 30) / 10_000) as u64
}

#[cfg(test)]
mod payout_tests {
    use super::*;
    #[test]
    fn fee_rounding_and_u64_boundary() {
        assert_eq!(payout_fee(0), 0);
        assert_eq!(payout_fee(333), 0);
        assert_eq!(payout_fee(334), 1);
        assert_eq!(payout_fee(33_333), 99);
        assert_eq!(payout_fee(10_000_000), 30_000);
        assert_eq!(payout_fee(u64::MAX), 55_340_232_221_128_654);
    }
}

#[program]
pub mod rave_escrow {
    use super::*;

    pub fn initialize_game_wallet(ctx: Context<InitializeGameWallet>) -> Result<()> {
        credit::initialize_wallet(ctx)
    }

    pub fn initialize_credit_bank(ctx: Context<InitializeCreditBank>) -> Result<()> {
        credit::initialize_bank(ctx)
    }

    pub fn fund_credit_bank(ctx: Context<FundCreditBank>, atoms: u64) -> Result<()> {
        credit::fund_bank(ctx, atoms)
    }

    pub fn credit_game_payout(ctx: Context<CreditGamePayout>, operation_id: [u8; 16], atoms: u64) -> Result<()> {
        credit::credit_payout(ctx, operation_id, atoms)
    }

    pub fn withdraw_game_wallet(ctx: Context<WithdrawGameWallet>, operation_id: [u8; 16], atoms: u64) -> Result<()> {
        credit::withdraw_wallet(ctx, operation_id, atoms)
    }

    pub fn open_game_overdraft(ctx: Context<OpenGameOverdraft>, operation_id: [u8; 16], principal: u64) -> Result<()> {
        credit::open_overdraft(ctx, operation_id, principal)
    }

    /// The settlement authority attests game completion, just as for release.
    /// Bundle this instruction with payouts for atomic game-end settlement.
    pub fn repay_game_overdraft(ctx: Context<RepayGameOverdraft>) -> Result<()> {
        credit::repay_overdraft(ctx)
    }

    pub fn cancel_game_overdraft(ctx: Context<CancelGameOverdraft>) -> Result<()> {
        credit::cancel_overdraft(ctx)
    }

    /// Create the single config PDA. Callable once; the signer becomes the
    /// settlement authority and the only account allowed to lock/settle rooms.
    pub fn initialize_config(ctx: Context<InitializeConfig>) -> Result<()> {
        let config = &mut ctx.accounts.config;
        config.admin = ctx.accounts.admin.key();
        config.paused = false;
        config.bump = ctx.bumps.config;
        config.rooms_created = 0;
        Ok(())
    }

    /// Pause new rooms and deposits without touching existing custody.
    pub fn set_paused(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
        ctx.accounts.config.paused = paused;
        Ok(())
    }

    /// Create a room with fixed terms. The mint and entry amount are immutable.
    pub fn create_room(
        ctx: Context<CreateRoom>,
        room_id: String,
        version: String,
        entry_atoms: u64,
    ) -> Result<()> {
        require!(!ctx.accounts.config.paused, EscrowError::Paused);
        require!(
            !room_id.is_empty()
                && room_id.len() <= 8
                && room_id.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit()),
            EscrowError::InvalidRoomId
        );
        require!(!version.is_empty() && version.len() <= 32, EscrowError::InvalidVersion);
        require!(entry_atoms > 0, EscrowError::InvalidEntryAmount);
        token::validate_mint(&ctx.accounts.mint.to_account_info())?;

        let room = &mut ctx.accounts.room;
        room.room_id = room_id;
        room.version = version;
        room.mint = ctx.accounts.mint.key();
        room.entry_atoms = entry_atoms;
        room.vault = Pubkey::default();
        room.state = ROOM_OPEN;
        room.total_deposited = 0;
        room.total_refunded = 0;
        room.total_released = 0;
        room.created_at = Clock::get()?.unix_timestamp;
        room.bump = ctx.bumps.room;
        room.vault_bump = 0;

        ctx.accounts.config.rooms_created = ctx.accounts.config.rooms_created.saturating_add(1);
        emit!(RoomCreated {
            room: room.key(),
            room_id: room.room_id.clone(),
            mint: room.mint,
            entry_atoms,
            version: room.version.clone(),
        });
        Ok(())
    }

    /// Open the room's vault token account. Authority is the room PDA, so no
    /// external key can move the funds.
    pub fn open_vault(ctx: Context<OpenVault>) -> Result<()> {
        token::validate_mint(&ctx.accounts.mint.to_account_info())?;
        let room = &mut ctx.accounts.room;
        require!(room.state == ROOM_OPEN, EscrowError::RoomNotOpen);
        require!(room.vault == Pubkey::default(), EscrowError::VaultAlreadyOpen);
        room.vault = ctx.accounts.vault.key();
        room.vault_bump = ctx.bumps.vault;
        Ok(())
    }

    /// Deposit the exact entry amount. The operation id is the idempotency key.
    pub fn deposit(ctx: Context<DepositFunds>, operation_id: [u8; 16], atoms: u64) -> Result<()> {
        require!(!ctx.accounts.config.paused, EscrowError::Paused);
        let room_key = ctx.accounts.room.key();
        let player_key = ctx.accounts.player.key();
        {
            let room = &ctx.accounts.room;
            require!(room.state == ROOM_OPEN, EscrowError::RoomNotOpen);
            require!(room.vault == ctx.accounts.vault.key(), EscrowError::VaultNotOpen);
            require!(atoms == room.entry_atoms, EscrowError::EntryAmountMismatch);
            require!(ctx.accounts.source.mint == room.mint, EscrowError::MintMismatch);
        }

        token::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.source.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.player.to_account_info(),
                },
            ),
            atoms,
            ctx.accounts.mint.decimals,
        )?;

        let deposit = &mut ctx.accounts.deposit;
        deposit.room = room_key;
        deposit.player = player_key;
        deposit.operation_id = operation_id;
        deposit.atoms = atoms;
        deposit.state = DEPOSIT_HELD;
        deposit.created_at = Clock::get()?.unix_timestamp;
        deposit.bump = ctx.bumps.deposit;

        let room = &mut ctx.accounts.room;
        room.total_deposited = room
            .total_deposited
            .checked_add(atoms)
            .ok_or(EscrowError::MathOverflow)?;

        emit!(DepositMade { room: room_key, player: player_key, operation_id, atoms });
        Ok(())
    }

    /// Refund one held deposit to the depositor's own token account.
    ///
    /// The player may self-refund while the room is open; the settlement
    /// authority may refund while open or locked (match cancelled). Never after
    /// a deposit was already refunded or settled.
    pub fn refund(ctx: Context<RefundDeposit>, operation_id: [u8; 16]) -> Result<()> {
        let room_key = ctx.accounts.room.key();
        let signer = ctx.accounts.signer.key();
        let is_admin = signer == ctx.accounts.config.admin;
        require!(
            is_admin || signer == ctx.accounts.player.key(),
            EscrowError::UnauthorizedRefund
        );
        require!(
            is_admin || ctx.accounts.room.state == ROOM_OPEN,
            EscrowError::RoomLocked
        );
        require!(
            ctx.accounts.room.state != ROOM_CLOSED,
            EscrowError::RoomClosed
        );
        require!(
            ctx.accounts.deposit.operation_id == operation_id && ctx.accounts.deposit.room == room_key,
            EscrowError::DepositMismatch
        );
        require!(
            ctx.accounts.deposit.state == DEPOSIT_HELD,
            EscrowError::AlreadySpent
        );

        let atoms = ctx.accounts.deposit.atoms;
        // The vault's token authority is the room PDA, so the signature must
        // use the room's seeds — not the vault's.
        let room_id = ctx.accounts.room.room_id.clone();
        let mint = ctx.accounts.room.mint;
        let room_bump = ctx.accounts.room.bump;
        let seeds: &[&[u8]] = &[b"room", room_id.as_bytes(), mint.as_ref(), &[room_bump]];
        token::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.destination.to_account_info(),
                    authority: ctx.accounts.room.to_account_info(),
                },
                &[seeds],
            ),
            atoms,
            ctx.accounts.mint.decimals,
        )?;

        let deposit = &mut ctx.accounts.deposit;
        deposit.state = DEPOSIT_REFUNDED;

        let room = &mut ctx.accounts.room;
        room.total_refunded = room
            .total_refunded
            .checked_add(atoms)
            .ok_or(EscrowError::MathOverflow)?;

        emit!(DepositRefunded {
            room: room_key,
            player: deposit.player,
            operation_id,
            atoms,
        });
        Ok(())
    }

    /// Stop deposits and self-service refunds because the match has started.
    pub fn lock_room(ctx: Context<AdminRoom>) -> Result<()> {
        let room = &mut ctx.accounts.room;
        require!(room.state == ROOM_OPEN, EscrowError::RoomNotOpen);
        room.state = ROOM_LOCKED;
        emit!(RoomLocked { room: room.key() });
        Ok(())
    }

    /// Pay an exact amount from the vault to a token account of the room mint.
    /// Only the settlement authority, only while locked.
    pub fn release(ctx: Context<Release>, atoms: u64) -> Result<()> {
        require!(atoms > 0, EscrowError::InvalidEntryAmount);
        let room_key = ctx.accounts.room.key();
        require!(
            ctx.accounts.room.state == ROOM_LOCKED,
            EscrowError::RoomNotLocked
        );
        require!(
            ctx.accounts.destination.mint == ctx.accounts.room.mint,
            EscrowError::MintMismatch
        );
        require!(
            ctx.accounts.destination.owner != room_key,
            EscrowError::CustodyLoop
        );

        let room_id = ctx.accounts.room.room_id.clone();
        let mint = ctx.accounts.room.mint;
        let room_bump = ctx.accounts.room.bump;
        let seeds: &[&[u8]] = &[b"room", room_id.as_bytes(), mint.as_ref(), &[room_bump]];
        token::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.destination.to_account_info(),
                    authority: ctx.accounts.room.to_account_info(),
                },
                &[seeds],
            ),
            atoms,
            ctx.accounts.mint.decimals,
        )?;

        let room = &mut ctx.accounts.room;
        room.total_released = room
            .total_released
            .checked_add(atoms)
            .ok_or(EscrowError::MathOverflow)?;
        require!(
            room.total_released
                .checked_add(room.total_refunded)
                .ok_or(EscrowError::MathOverflow)?
                <= room.total_deposited,
            EscrowError::AccountingOverflow
        );

        emit!(Released {
            room: room_key,
            destination: ctx.accounts.destination.key(),
            atoms,
            total_released: room.total_released,
        });
        Ok(())
    }

    /// Open the protocol fee vault for one mint. Fees retained by
    /// `release_with_fee` land here; only `sweep_fees` can move them out.
    pub fn open_fee_vault(ctx: Context<OpenFeeVault>) -> Result<()> {
        token::validate_mint(&ctx.accounts.mint.to_account_info())?;
        let routes = &mut ctx.accounts.fee_routes;
        routes.mint = ctx.accounts.mint.key();
        routes.bank = ctx.accounts.bank_destination.key();
        routes.buyback = ctx.accounts.buyback_destination.key();
        routes.team = ctx.accounts.team_destination.key();
        routes.total_swept = 0;
        routes.bump = ctx.bumps.fee_routes;
        emit!(FeeVaultOpened {
            mint: ctx.accounts.mint.key(),
            fee_vault: ctx.accounts.fee_vault.key(),
        });
        Ok(())
    }

    /// Pay a real-money withdrawal: the destination receives the net amount and
    /// the payout fee is moved to the protocol fee vault, so the room vault
    /// debits the full gross. Only the settlement authority, only while locked.
    pub fn release_with_fee(
        ctx: Context<ReleaseWithFee>,
        operation_id: [u8; 16],
        gross: u64,
    ) -> Result<()> {
        let fee_atoms = payout_fee(gross);
        let net_atoms = gross - fee_atoms;
        require!(net_atoms > 0, EscrowError::InvalidEntryAmount);
        let room_key = ctx.accounts.room.key();
        require!(
            ctx.accounts.room.state == ROOM_LOCKED,
            EscrowError::RoomNotLocked
        );
        require!(
            ctx.accounts.destination.mint == ctx.accounts.room.mint,
            EscrowError::MintMismatch
        );
        require!(
            ctx.accounts.fee_vault.mint == ctx.accounts.room.mint,
            EscrowError::MintMismatch
        );
        require!(
            ctx.accounts.destination.owner != room_key,
            EscrowError::CustodyLoop
        );

        require_keys_neq!(ctx.accounts.destination.key(), ctx.accounts.fee_vault.key(), EscrowError::CustodyLoop);
        let room_id = ctx.accounts.room.room_id.clone();
        let mint = ctx.accounts.room.mint;
        let room_bump = ctx.accounts.room.bump;
        let seeds: &[&[u8]] = &[b"room", room_id.as_bytes(), mint.as_ref(), &[room_bump]];
        token::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.destination.to_account_info(),
                    authority: ctx.accounts.room.to_account_info(),
                },
                &[seeds],
            ),
            net_atoms,
            ctx.accounts.mint.decimals,
        )?;
        if fee_atoms > 0 {
            token::transfer_checked(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    TransferChecked {
                        from: ctx.accounts.vault.to_account_info(),
                        mint: ctx.accounts.mint.to_account_info(),
                        to: ctx.accounts.fee_vault.to_account_info(),
                        authority: ctx.accounts.room.to_account_info(),
                    },
                    &[seeds],
                ),
                fee_atoms,
                ctx.accounts.mint.decimals,
            )?;
        }

        let room = &mut ctx.accounts.room;
        room.total_released = room
            .total_released
            .checked_add(gross)
            .ok_or(EscrowError::MathOverflow)?;
        require!(
            room.total_released
                .checked_add(room.total_refunded)
                .ok_or(EscrowError::MathOverflow)?
                <= room.total_deposited,
            EscrowError::AccountingOverflow
        );

        ctx.accounts.receipt.set_inner(PayoutReceipt {
            source: room_key, destination: ctx.accounts.destination.key(), mint,
            operation_id, gross, fee_atoms,
        });
        emit!(ReleasedWithFee {
            room: room_key,
            operation_id,
            destination: ctx.accounts.destination.key(),
            fee_vault: ctx.accounts.fee_vault.key(),
            net_atoms,
            fee_atoms,
            total_released: room.total_released,
        });
        Ok(())
    }

    /// Move accrued payout fees out of the fee vault with the agreed split:
    /// 20% Bank, 20% project-token buyback/burn funding, 60% team/business.
    /// Bank and buyback shares floor to whole atoms; team receives the remainder.
    pub fn sweep_fees(ctx: Context<SweepFees>, operation_id: [u8; 16], atoms: u64) -> Result<()> {
        require!(atoms > 0, EscrowError::InvalidEntryAmount);
        require!(
            ctx.accounts.fee_vault.amount >= atoms,
            EscrowError::InsufficientFees
        );
        let previous = ctx.accounts.fee_routes.total_swept;
        let total = previous.checked_add(atoms).ok_or(EscrowError::MathOverflow)?;
        let bank = atoms / 5;
        let buyback = bank;
        let team = atoms
            .checked_sub(bank)
            .and_then(|rest| rest.checked_sub(buyback))
            .ok_or(EscrowError::MathOverflow)?;

        let config_bump = [ctx.accounts.config.bump];
        let seeds: &[&[u8]] = &[b"config", &config_bump];
        for (destination, amount) in [
            (ctx.accounts.bank_destination.to_account_info(), bank),
            (ctx.accounts.buyback_destination.to_account_info(), buyback),
            (ctx.accounts.team_destination.to_account_info(), team),
        ] {
            if amount > 0 {
                token::transfer_checked(
                    CpiContext::new_with_signer(
                        ctx.accounts.token_program.to_account_info(),
                        TransferChecked {
                            from: ctx.accounts.fee_vault.to_account_info(),
                            mint: ctx.accounts.mint.to_account_info(),
                            to: destination,
                            authority: ctx.accounts.config.to_account_info(),
                        },
                        &[seeds],
                    ),
                    amount,
                    ctx.accounts.mint.decimals,
                )?;
            }
        }

        ctx.accounts.fee_routes.total_swept = total;
        ctx.accounts.receipt.set_inner(FeeSweepReceipt {
            mint: ctx.accounts.mint.key(), operation_id, atoms, bank, buyback, team,
        });
        emit!(FeesSwept {
            mint: ctx.accounts.mint.key(),
            operation_id,
            fee_vault: ctx.accounts.fee_vault.key(),
            atoms,
            bank,
            buyback,
            team,
        });
        Ok(())
    }

    /// Record the outcome of a settled deposit for auditability.
    pub fn mark_deposit(ctx: Context<MarkDeposit>, _operation_id: [u8; 16]) -> Result<()> {
        require!(
            ctx.accounts.room.state == ROOM_LOCKED,
            EscrowError::RoomNotLocked
        );
        let deposit = &mut ctx.accounts.deposit;
        require!(deposit.state == DEPOSIT_HELD, EscrowError::AlreadySpent);
        deposit.state = DEPOSIT_SETTLED;
        Ok(())
    }

    /// Close a fully settled room. Refuses unless the vault is empty and every
    /// deposited atom was either refunded or released.
    pub fn close_room(ctx: Context<CloseRoom>) -> Result<()> {
        let room_key = ctx.accounts.room.key();
        let room_id = ctx.accounts.room.room_id.clone();
        let mint = ctx.accounts.room.mint;
        let room_bump = ctx.accounts.room.bump;
        let total_deposited = ctx.accounts.room.total_deposited;
        let total_refunded = ctx.accounts.room.total_refunded;
        let total_released = ctx.accounts.room.total_released;
        require!(ctx.accounts.room.state == ROOM_LOCKED, EscrowError::RoomNotLocked);
        require!(ctx.accounts.vault.amount == 0, EscrowError::VaultNotEmpty);
        require!(
            total_released
                .checked_add(total_refunded)
                .ok_or(EscrowError::MathOverflow)?
                == total_deposited,
            EscrowError::AccountingMismatch
        );
        ctx.accounts.room.state = ROOM_CLOSED;

        let seeds: &[&[u8]] = &[b"room", room_id.as_bytes(), mint.as_ref(), &[room_bump]];
        token::close_account(CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            CloseAccount {
                account: ctx.accounts.vault.to_account_info(),
                destination: ctx.accounts.admin.to_account_info(),
                authority: ctx.accounts.room.to_account_info(),
            },
            &[seeds],
        ))?;

        emit!(RoomClosed { room: room_key, total_deposited, total_refunded, total_released });
        Ok(())
    }
}

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub paused: bool,
    pub bump: u8,
    pub rooms_created: u64,
}

#[account]
#[derive(InitSpace)]
pub struct Room {
    #[max_len(8)]
    pub room_id: String,
    #[max_len(32)]
    pub version: String,
    pub mint: Pubkey,
    pub entry_atoms: u64,
    pub vault: Pubkey,
    pub state: u8,
    pub total_deposited: u64,
    pub total_refunded: u64,
    pub total_released: u64,
    pub created_at: i64,
    pub bump: u8,
    pub vault_bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Deposit {
    pub room: Pubkey,
    pub player: Pubkey,
    pub operation_id: [u8; 16],
    pub atoms: u64,
    pub state: u8,
    pub created_at: i64,
    pub bump: u8,
}

#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
#[instruction(room_id: String)]
pub struct CreateRoom<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        init,
        payer = creator,
        space = 8 + Room::INIT_SPACE,
        seeds = [b"room", room_id.as_bytes(), mint.key().as_ref()],
        bump
    )]
    pub room: Box<Account<'info, Room>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OpenVault<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [b"room", room.room_id.as_bytes(), room.mint.as_ref()],
        bump = room.bump
    )]
    pub room: Box<Account<'info, Room>>,
    #[account(constraint = mint.key() == room.mint @ EscrowError::MintMismatch)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        init,
        payer = creator,
        seeds = [b"vault", room.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = room,
        token::token_program = token_program
    )]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(operation_id: [u8; 16], atoms: u64)]
pub struct DepositFunds<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [b"room", room.room_id.as_bytes(), room.mint.as_ref()],
        bump = room.bump
    )]
    pub room: Box<Account<'info, Room>>,
    #[account(constraint = mint.key() == room.mint @ EscrowError::MintMismatch)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, seeds = [b"vault", room.key().as_ref()], bump = room.vault_bump)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut,
        constraint = source.owner == player.key() @ EscrowError::OwnerMismatch,
        constraint = source.mint == room.mint @ EscrowError::MintMismatch
    )]
    pub source: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        init,
        payer = player,
        space = 8 + Deposit::INIT_SPACE,
        seeds = [b"deposit", room.key().as_ref(), player.key().as_ref(), operation_id.as_ref()],
        bump
    )]
    pub deposit: Box<Account<'info, Deposit>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(operation_id: [u8; 16])]
pub struct RefundDeposit<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [b"room", room.room_id.as_bytes(), room.mint.as_ref()],
        bump = room.bump
    )]
    pub room: Box<Account<'info, Room>>,
    #[account(constraint = mint.key() == room.mint @ EscrowError::MintMismatch)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, seeds = [b"vault", room.key().as_ref()], bump = room.vault_bump)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    /// CHECK: constrained against the deposit record below.
    pub player: UncheckedAccount<'info>,
    #[account(
        mut,
        seeds = [b"deposit", room.key().as_ref(), player.key().as_ref(), operation_id.as_ref()],
        bump = deposit.bump,
        constraint = deposit.player == player.key() @ EscrowError::DepositMismatch
    )]
    pub deposit: Box<Account<'info, Deposit>>,
    #[account(
        mut,
        constraint = destination.mint == room.mint @ EscrowError::MintMismatch,
        constraint = destination.owner == player.key() @ EscrowError::OwnerMismatch
    )]
    pub destination: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct AdminRoom<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [b"room", room.room_id.as_bytes(), room.mint.as_ref()],
        bump = room.bump
    )]
    pub room: Box<Account<'info, Room>>,
}

#[derive(Accounts)]
pub struct Release<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [b"room", room.room_id.as_bytes(), room.mint.as_ref()],
        bump = room.bump
    )]
    pub room: Box<Account<'info, Room>>,
    #[account(constraint = mint.key() == room.mint @ EscrowError::MintMismatch)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, seeds = [b"vault", room.key().as_ref()], bump = room.vault_bump)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub destination: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct OpenFeeVault<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(init, payer=admin, space=8+FeeRoutes::INIT_SPACE, seeds=[b"fee-routes", mint.key().as_ref()], bump)]
    pub fee_routes: Box<Account<'info, FeeRoutes>>,
    #[account(token::mint=mint, token::token_program=token_program, constraint=bank_destination.owner != config.key() @ EscrowError::CustodyLoop)]
    pub bank_destination: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(token::mint=mint, token::token_program=token_program,
        constraint=buyback_destination.owner != config.key() @ EscrowError::CustodyLoop,
        constraint=buyback_destination.key() != bank_destination.key() @ EscrowError::DuplicateFeeDestination)]
    pub buyback_destination: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(token::mint=mint, token::token_program=token_program,
        constraint=team_destination.owner != config.key() @ EscrowError::CustodyLoop,
        constraint=team_destination.key() != bank_destination.key() @ EscrowError::DuplicateFeeDestination,
        constraint=team_destination.key() != buyback_destination.key() @ EscrowError::DuplicateFeeDestination)]
    pub team_destination: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        init,
        payer = admin,
        seeds = [b"fee-vault", mint.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = config,
        token::token_program = token_program
    )]
    pub fee_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(operation_id: [u8; 16])]
pub struct ReleaseWithFee<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [b"room", room.room_id.as_bytes(), room.mint.as_ref()],
        bump = room.bump
    )]
    pub room: Box<Account<'info, Room>>,
    #[account(constraint = mint.key() == room.mint @ EscrowError::MintMismatch)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, seeds = [b"vault", room.key().as_ref()], bump = room.vault_bump)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut,
        constraint = destination.mint == room.mint @ EscrowError::MintMismatch,
        constraint = destination.owner != room.key() @ EscrowError::CustodyLoop
    )]
    pub destination: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut,
        seeds = [b"fee-vault", room.mint.as_ref()],
        bump,
        token::mint = room.mint,
        token::authority = config
    )]
    pub fee_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(init, payer=admin, space=8+PayoutReceipt::INIT_SPACE, seeds=[b"payout", room.key().as_ref(), operation_id.as_ref()], bump)]
    pub receipt: Box<Account<'info, PayoutReceipt>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(operation_id: [u8; 16])]
pub struct SweepFees<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(constraint = mint.key() == fee_vault.mint @ EscrowError::MintMismatch)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        mut,
        seeds = [b"fee-vault", mint.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = config
    )]
    pub fee_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, seeds=[b"fee-routes", mint.key().as_ref()], bump=fee_routes.bump, has_one=mint)]
    pub fee_routes: Box<Account<'info, FeeRoutes>>,
    #[account(
        mut,
        address = fee_routes.bank,
        constraint = bank_destination.mint == mint.key() @ EscrowError::MintMismatch,
        constraint = bank_destination.key() != fee_vault.key() @ EscrowError::DuplicateFeeDestination
    )]
    pub bank_destination: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut,
        address = fee_routes.buyback,
        constraint = buyback_destination.mint == mint.key() @ EscrowError::MintMismatch,
        constraint = buyback_destination.key() != fee_vault.key() @ EscrowError::DuplicateFeeDestination,
        constraint = buyback_destination.key() != bank_destination.key() @ EscrowError::DuplicateFeeDestination
    )]
    pub buyback_destination: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut,
        address = fee_routes.team,
        constraint = team_destination.mint == mint.key() @ EscrowError::MintMismatch,
        constraint = team_destination.key() != fee_vault.key() @ EscrowError::DuplicateFeeDestination,
        constraint = team_destination.key() != bank_destination.key() @ EscrowError::DuplicateFeeDestination,
        constraint = team_destination.key() != buyback_destination.key() @ EscrowError::DuplicateFeeDestination
    )]
    pub team_destination: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(init, payer=admin, space=8+FeeSweepReceipt::INIT_SPACE, seeds=[b"fee-sweep", mint.key().as_ref(), operation_id.as_ref()], bump)]
    pub receipt: Box<Account<'info, FeeSweepReceipt>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[account]
#[derive(InitSpace)]
pub struct FeeRoutes {
    pub mint: Pubkey, pub bank: Pubkey, pub buyback: Pubkey, pub team: Pubkey,
    pub total_swept: u64, pub bump: u8,
}

/// Never closed: a replay remains rejected even after a room has closed.
#[account]
#[derive(InitSpace)]
pub struct PayoutReceipt {
    pub source: Pubkey, pub destination: Pubkey, pub mint: Pubkey,
    pub operation_id: [u8; 16], pub gross: u64, pub fee_atoms: u64,
}

#[account]
#[derive(InitSpace)]
pub struct FeeSweepReceipt {
    pub mint: Pubkey, pub operation_id: [u8; 16], pub atoms: u64,
    pub bank: u64, pub buyback: u64, pub team: u64,
}

#[derive(Accounts)]
#[instruction(operation_id: [u8; 16])]
pub struct MarkDeposit<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(
        seeds = [b"room", room.room_id.as_bytes(), room.mint.as_ref()],
        bump = room.bump
    )]
    pub room: Box<Account<'info, Room>>,
    #[account(
        mut,
        seeds = [b"deposit", room.key().as_ref(), deposit.player.as_ref(), operation_id.as_ref()],
        bump = deposit.bump
    )]
    pub deposit: Box<Account<'info, Deposit>>,
}

#[derive(Accounts)]
pub struct CloseRoom<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump, has_one = admin @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        close = admin,
        seeds = [b"room", room.room_id.as_bytes(), room.mint.as_ref()],
        bump = room.bump
    )]
    pub room: Box<Account<'info, Room>>,
    #[account(mut, seeds = [b"vault", room.key().as_ref()], bump = room.vault_bump)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[event]
pub struct RoomCreated {
    pub room: Pubkey,
    pub room_id: String,
    pub mint: Pubkey,
    pub entry_atoms: u64,
    pub version: String,
}

#[event]
pub struct RoomLocked {
    pub room: Pubkey,
}

#[event]
pub struct DepositMade {
    pub room: Pubkey,
    pub player: Pubkey,
    pub operation_id: [u8; 16],
    pub atoms: u64,
}

#[event]
pub struct DepositRefunded {
    pub room: Pubkey,
    pub player: Pubkey,
    pub operation_id: [u8; 16],
    pub atoms: u64,
}

#[event]
pub struct Released {
    pub room: Pubkey,
    pub destination: Pubkey,
    pub atoms: u64,
    pub total_released: u64,
}

#[event]
pub struct FeeVaultOpened {
    pub mint: Pubkey,
    pub fee_vault: Pubkey,
}

#[event]
pub struct ReleasedWithFee {
    pub room: Pubkey,
    pub operation_id: [u8; 16],
    pub destination: Pubkey,
    pub fee_vault: Pubkey,
    pub net_atoms: u64,
    pub fee_atoms: u64,
    pub total_released: u64,
}

#[event]
pub struct FeesSwept {
    pub mint: Pubkey,
    pub operation_id: [u8; 16],
    pub fee_vault: Pubkey,
    pub atoms: u64,
    pub bank: u64,
    pub buyback: u64,
    pub team: u64,
}

#[event]
pub struct RoomClosed {
    pub room: Pubkey,
    pub total_deposited: u64,
    pub total_refunded: u64,
    pub total_released: u64,
}

#[error_code]
pub enum EscrowError {
    #[msg("Escrow is paused")]
    Paused,
    #[msg("Room id must be 1-8 uppercase ASCII letters or digits")]
    InvalidRoomId,
    #[msg("Version must be 1-32 characters")]
    InvalidVersion,
    #[msg("Entry amount must be greater than zero")]
    InvalidEntryAmount,
    #[msg("Room is not open")]
    RoomNotOpen,
    #[msg("Room is not locked")]
    RoomNotLocked,
    #[msg("Room is closed")]
    RoomClosed,
    #[msg("Vault is already open")]
    VaultAlreadyOpen,
    #[msg("Vault is not open yet")]
    VaultNotOpen,
    #[msg("Entry amount does not match the room terms")]
    EntryAmountMismatch,
    #[msg("Token mint does not match the room")]
    MintMismatch,
    #[msg("Token account owner does not match the player")]
    OwnerMismatch,
    #[msg("Signer is not authorized")]
    Unauthorized,
    #[msg("Signer may not refund this deposit")]
    UnauthorizedRefund,
    #[msg("Room is locked")]
    RoomLocked,
    #[msg("Deposit is already refunded or settled")]
    AlreadySpent,
    #[msg("Deposit record does not match this operation")]
    DepositMismatch,
    #[msg("Vault must be empty before closing")]
    VaultNotEmpty,
    #[msg("Refunded plus released must equal deposited")]
    AccountingMismatch,
    #[msg("Refunded plus released would exceed deposited")]
    AccountingOverflow,
    #[msg("Arithmetic overflow")]
    MathOverflow,
    #[msg("Destination cannot be the vault owner")]
    CustodyLoop,
    #[msg("Fee vault does not hold enough accrued fees")]
    InsufficientFees,
    #[msg("Fee destinations must be distinct and must not be the fee vault")]
    DuplicateFeeDestination,
    #[msg("Token program does not match the mint/account owner")]
    TokenProgramMismatch,
    #[msg("Token extension is not approved for exact-amount custody")]
    UnsupportedTokenExtension,
}
