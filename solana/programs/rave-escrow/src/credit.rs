//! Game-wallet proceeds and fully collateralized overdrafts. No normal-wallet
//! deposit can increase eligibility. Authoritative game results remain an admin
//! trust boundary; this program does not execute the board-game engine.
use crate::*;

pub const LOAN_OPEN: u8 = 0;
pub const LOAN_REPAID: u8 = 1;
pub const LOAN_CANCELLED: u8 = 2;

fn add(a: u64, b: u64) -> Result<u64> {
    a.checked_add(b).ok_or_else(|| error!(EscrowError::MathOverflow))
}

pub fn terms(eligible: u64, principal: u64) -> Result<(u64, u64)> {
    require!(principal > 0 && principal <= eligible / 5, CreditError::LimitExceeded);
    // ceil(principal * 2 / 100), without u64 intermediate overflow.
    let interest = ((principal as u128 * 2 + 99) / 100) as u64;
    let reserve = add(principal, interest)?;
    require!(reserve <= eligible, CreditError::InsufficientEligible);
    Ok((interest, reserve))
}

pub fn initialize_wallet(ctx: Context<InitializeGameWallet>) -> Result<()> {
    token::validate_mint(&ctx.accounts.mint.to_account_info())?;
    let wallet = &mut ctx.accounts.game_wallet;
    wallet.player = ctx.accounts.player.key();
    wallet.mint = ctx.accounts.mint.key();
    wallet.eligible = 0;
    wallet.reserved = 0;
    wallet.active_loan = Pubkey::default();
    wallet.bump = ctx.bumps.game_wallet;
    wallet.vault_bump = ctx.bumps.game_vault;
    Ok(())
}

pub fn initialize_bank(ctx: Context<InitializeCreditBank>) -> Result<()> {
    token::validate_mint(&ctx.accounts.mint.to_account_info())?;
    ctx.accounts.bank.mint = ctx.accounts.mint.key();
    ctx.accounts.bank.bump = ctx.bumps.bank;
    ctx.accounts.bank.vault_bump = ctx.bumps.bank_vault;
    Ok(())
}

pub fn fund_bank(ctx: Context<FundCreditBank>, atoms: u64) -> Result<()> {
    require!(atoms > 0, EscrowError::InvalidEntryAmount);
    token::transfer_checked(CpiContext::new(ctx.accounts.token_program.to_account_info(), TransferChecked {
        from: ctx.accounts.source.to_account_info(), mint: ctx.accounts.mint.to_account_info(), to: ctx.accounts.bank_vault.to_account_info(),
        authority: ctx.accounts.admin.to_account_info(),
    }), atoms, ctx.accounts.mint.decimals)
}

pub fn credit_payout(ctx: Context<CreditGamePayout>, operation_id: [u8; 16], atoms: u64) -> Result<()> {
    require!(atoms > 0, EscrowError::InvalidEntryAmount);
    require!(ctx.accounts.room.state == ROOM_LOCKED, EscrowError::RoomNotLocked);
    let room = &ctx.accounts.room;
    let released = add(room.total_released, atoms)?;
    require!(add(released, room.total_refunded)? <= room.total_deposited, EscrowError::AccountingOverflow);
    let bump = [room.bump];
    let seeds: &[&[u8]] = &[b"room", room.room_id.as_bytes(), room.mint.as_ref(), &bump];
    token::transfer_checked(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), TransferChecked {
        from: ctx.accounts.vault.to_account_info(), mint: ctx.accounts.mint.to_account_info(), to: ctx.accounts.game_vault.to_account_info(),
        authority: ctx.accounts.room.to_account_info(),
    }, &[seeds]), atoms, ctx.accounts.mint.decimals)?;
    ctx.accounts.room.total_released = released;
    ctx.accounts.game_wallet.eligible = add(ctx.accounts.game_wallet.eligible, atoms)?;
    let receipt = &mut ctx.accounts.receipt;
    receipt.room = ctx.accounts.room.key();
    receipt.game_wallet = ctx.accounts.game_wallet.key();
    receipt.operation_id = operation_id;
    receipt.atoms = atoms;
    receipt.bump = ctx.bumps.receipt;
    emit!(GamePayoutCredited { room: receipt.room, game_wallet: receipt.game_wallet, operation_id, atoms });
    Ok(())
}

pub fn withdraw_wallet(ctx: Context<WithdrawGameWallet>, operation_id: [u8; 16], atoms: u64) -> Result<()> {
    let wallet = &ctx.accounts.game_wallet;
    require!(atoms > 0 && atoms <= wallet.eligible, CreditError::InsufficientEligible);
    require!(ctx.accounts.game_vault.amount >= add(wallet.eligible, wallet.reserved)?, CreditError::UnbackedWallet);
    let bump = [wallet.bump];
    let seeds: &[&[u8]] = &[b"game-wallet", wallet.player.as_ref(), wallet.mint.as_ref(), &bump];
    let fee_atoms = payout_fee(atoms);
    token::transfer_checked(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), TransferChecked {
        from: ctx.accounts.game_vault.to_account_info(), mint: ctx.accounts.mint.to_account_info(), to: ctx.accounts.destination.to_account_info(),
        authority: ctx.accounts.game_wallet.to_account_info(),
    }, &[seeds]), atoms - fee_atoms, ctx.accounts.mint.decimals)?;
    if fee_atoms > 0 {
        token::transfer_checked(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), TransferChecked {
            from: ctx.accounts.game_vault.to_account_info(), mint: ctx.accounts.mint.to_account_info(), to: ctx.accounts.fee_vault.to_account_info(),
            authority: ctx.accounts.game_wallet.to_account_info(),
        }, &[seeds]), fee_atoms, ctx.accounts.mint.decimals)?;
    }
    ctx.accounts.receipt.set_inner(PayoutReceipt {
        source: wallet.key(), destination: ctx.accounts.destination.key(), mint: wallet.mint,
        operation_id, gross: atoms, fee_atoms,
    });
    ctx.accounts.game_wallet.eligible -= atoms;
    emit!(GameWalletWithdrawn { game_wallet: ctx.accounts.game_wallet.key(), operation_id, gross: atoms, fee_atoms });
    Ok(())
}

pub fn open_overdraft(ctx: Context<OpenGameOverdraft>, operation_id: [u8; 16], principal: u64) -> Result<()> {
    require!(!ctx.accounts.config.paused, EscrowError::Paused);
    require!(ctx.accounts.room.state == ROOM_OPEN, EscrowError::RoomNotOpen);
    require!(ctx.accounts.deposit.state == DEPOSIT_HELD, EscrowError::AlreadySpent);
    let wallet = &ctx.accounts.game_wallet;
    require!(wallet.active_loan == Pubkey::default(), CreditError::LoanAlreadyOpen);
    require!(ctx.accounts.game_vault.amount >= add(wallet.eligible, wallet.reserved)?, CreditError::UnbackedWallet);
    let (interest, reserve) = terms(wallet.eligible, principal)?;
    let bank = &ctx.accounts.bank;
    let bump = [bank.bump];
    let seeds: &[&[u8]] = &[b"credit-bank", bank.mint.as_ref(), &bump];
    // Principal never enters the borrower's normal or eligible wallet.
    token::transfer_checked(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), TransferChecked {
        from: ctx.accounts.bank_vault.to_account_info(), mint: ctx.accounts.mint.to_account_info(), to: ctx.accounts.vault.to_account_info(),
        authority: ctx.accounts.bank.to_account_info(),
    }, &[seeds]), principal, ctx.accounts.mint.decimals)?;
    let loan = &mut ctx.accounts.loan;
    loan.game_wallet = ctx.accounts.game_wallet.key();
    loan.room = ctx.accounts.room.key();
    loan.bank = ctx.accounts.bank.key();
    loan.player = ctx.accounts.player.key();
    loan.operation_id = operation_id;
    loan.principal = principal;
    loan.interest = interest;
    loan.state = LOAN_OPEN;
    loan.bump = ctx.bumps.loan;
    ctx.accounts.game_wallet.eligible -= reserve;
    ctx.accounts.game_wallet.reserved = add(ctx.accounts.game_wallet.reserved, reserve)?;
    ctx.accounts.game_wallet.active_loan = loan.key();
    ctx.accounts.room.total_deposited = add(ctx.accounts.room.total_deposited, principal)?;
    emit!(OverdraftFunded { loan: loan.key(), room: loan.room, player: loan.player, mint: ctx.accounts.bank.mint, operation_id, principal, interest });
    Ok(())
}

pub fn repay_overdraft(ctx: Context<RepayGameOverdraft>) -> Result<()> {
    require!(ctx.accounts.loan.state == LOAN_OPEN, CreditError::LoanClosed);
    let total = add(ctx.accounts.loan.principal, ctx.accounts.loan.interest)?;
    let wallet = &ctx.accounts.game_wallet;
    require!(wallet.reserved >= total, CreditError::UnbackedWallet);
    require!(ctx.accounts.game_vault.amount >= add(wallet.eligible, wallet.reserved)?, CreditError::UnbackedWallet);
    let bump = [wallet.bump];
    let seeds: &[&[u8]] = &[b"game-wallet", wallet.player.as_ref(), wallet.mint.as_ref(), &bump];
    token::transfer_checked(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), TransferChecked {
        from: ctx.accounts.game_vault.to_account_info(), mint: ctx.accounts.mint.to_account_info(), to: ctx.accounts.bank_vault.to_account_info(),
        authority: ctx.accounts.game_wallet.to_account_info(),
    }, &[seeds]), total, ctx.accounts.mint.decimals)?;
    ctx.accounts.game_wallet.reserved -= total;
    ctx.accounts.game_wallet.active_loan = Pubkey::default();
    ctx.accounts.loan.state = LOAN_REPAID;
    emit!(OverdraftRepaid { loan: ctx.accounts.loan.key(), principal: ctx.accounts.loan.principal, interest: ctx.accounts.loan.interest });
    Ok(())
}

pub fn cancel_overdraft(ctx: Context<CancelGameOverdraft>) -> Result<()> {
    require!(ctx.accounts.loan.state == LOAN_OPEN, CreditError::LoanClosed);
    // Once play starts, ordinary cancellation must not draw on other players'
    // escrow to return spent loan funds. That needs a separate reviewed flow.
    require!(ctx.accounts.room.state == ROOM_OPEN, EscrowError::RoomNotOpen);
    let principal = ctx.accounts.loan.principal;
    let total = add(principal, ctx.accounts.loan.interest)?;
    require!(ctx.accounts.game_wallet.reserved >= total, CreditError::UnbackedWallet);
    let room = &ctx.accounts.room;
    let refunded = add(room.total_refunded, principal)?;
    require!(add(refunded, room.total_released)? <= room.total_deposited, EscrowError::AccountingOverflow);
    let bump = [room.bump];
    let seeds: &[&[u8]] = &[b"room", room.room_id.as_bytes(), room.mint.as_ref(), &bump];
    token::transfer_checked(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), TransferChecked {
        from: ctx.accounts.vault.to_account_info(), mint: ctx.accounts.mint.to_account_info(), to: ctx.accounts.bank_vault.to_account_info(),
        authority: ctx.accounts.room.to_account_info(),
    }, &[seeds]), principal, ctx.accounts.mint.decimals)?;
    ctx.accounts.room.total_refunded = refunded;
    ctx.accounts.game_wallet.reserved -= total;
    ctx.accounts.game_wallet.eligible = add(ctx.accounts.game_wallet.eligible, total)?;
    ctx.accounts.game_wallet.active_loan = Pubkey::default();
    ctx.accounts.loan.state = LOAN_CANCELLED;
    emit!(OverdraftCancelled { loan: ctx.accounts.loan.key(), principal_returned: principal });
    Ok(())
}

#[account]
#[derive(InitSpace)]
pub struct GameWallet {
    pub player: Pubkey,
    pub mint: Pubkey,
    pub eligible: u64,
    pub reserved: u64,
    pub active_loan: Pubkey,
    pub bump: u8,
    pub vault_bump: u8,
}
#[account]
#[derive(InitSpace)]
pub struct CreditBank { pub mint: Pubkey, pub bump: u8, pub vault_bump: u8 }
#[account]
#[derive(InitSpace)]
pub struct GamePayoutReceipt {
    pub room: Pubkey, pub game_wallet: Pubkey, pub operation_id: [u8; 16], pub atoms: u64, pub bump: u8,
}
#[account]
#[derive(InitSpace)]
pub struct GameOverdraft {
    pub game_wallet: Pubkey, pub room: Pubkey, pub bank: Pubkey, pub player: Pubkey,
    pub operation_id: [u8; 16], pub principal: u64, pub interest: u64, pub state: u8, pub bump: u8,
}

#[derive(Accounts)]
pub struct InitializeGameWallet<'info> {
    #[account(mut)] pub player: Signer<'info>,
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(init, payer=player, space=8+GameWallet::INIT_SPACE, seeds=[b"game-wallet", player.key().as_ref(), mint.key().as_ref()], bump)]
    pub game_wallet: Box<Account<'info, GameWallet>>,
    #[account(init, payer=player, seeds=[b"game-vault", game_wallet.key().as_ref()], bump, token::mint=mint, token::authority=game_wallet, token::token_program=token_program)]
    pub game_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitializeCreditBank<'info> {
    #[account(mut)] pub admin: Signer<'info>,
    #[account(seeds=[b"config"], bump=config.bump, has_one=admin @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(init, payer=admin, space=8+CreditBank::INIT_SPACE, seeds=[b"credit-bank", mint.key().as_ref()], bump)]
    pub bank: Box<Account<'info, CreditBank>>,
    #[account(init, payer=admin, seeds=[b"credit-bank-vault", bank.key().as_ref()], bump, token::mint=mint, token::authority=bank, token::token_program=token_program)]
    pub bank_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FundCreditBank<'info> {
    pub admin: Signer<'info>,
    #[account(seeds=[b"config"], bump=config.bump, has_one=admin @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(seeds=[b"credit-bank", bank.mint.as_ref()], bump=bank.bump)]
    pub bank: Box<Account<'info, CreditBank>>,
    #[account(constraint = mint.key() == bank.mint @ EscrowError::MintMismatch)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, seeds=[b"credit-bank-vault", bank.key().as_ref()], bump=bank.vault_bump, token::mint=bank.mint, token::authority=bank)]
    pub bank_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint=bank.mint, token::authority=admin)]
    pub source: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
#[instruction(operation_id: [u8; 16])]
pub struct CreditGamePayout<'info> {
    #[account(mut)] pub admin: Signer<'info>,
    #[account(seeds=[b"config"], bump=config.bump, has_one=admin @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds=[b"room", room.room_id.as_bytes(), room.mint.as_ref()], bump=room.bump)]
    pub room: Box<Account<'info, Room>>,
    #[account(constraint = mint.key() == room.mint @ EscrowError::MintMismatch)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, seeds=[b"vault", room.key().as_ref()], bump=room.vault_bump, address=room.vault, token::mint=room.mint, token::authority=room)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, seeds=[b"game-wallet", game_wallet.player.as_ref(), room.mint.as_ref()], bump=game_wallet.bump, constraint=game_wallet.mint==room.mint @ EscrowError::MintMismatch)]
    pub game_wallet: Box<Account<'info, GameWallet>>,
    #[account(mut, seeds=[b"game-vault", game_wallet.key().as_ref()], bump=game_wallet.vault_bump, token::mint=game_wallet.mint, token::authority=game_wallet)]
    pub game_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(init, payer=admin, space=8+GamePayoutReceipt::INIT_SPACE, seeds=[b"game-payout", room.key().as_ref(), operation_id.as_ref()], bump)]
    pub receipt: Box<Account<'info, GamePayoutReceipt>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(operation_id: [u8; 16])]
pub struct WithdrawGameWallet<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(seeds=[b"config"], bump=config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds=[b"game-wallet", player.key().as_ref(), game_wallet.mint.as_ref()], bump=game_wallet.bump, has_one=player)]
    pub game_wallet: Box<Account<'info, GameWallet>>,
    #[account(constraint = mint.key() == game_wallet.mint @ EscrowError::MintMismatch)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, seeds=[b"game-vault", game_wallet.key().as_ref()], bump=game_wallet.vault_bump, token::mint=game_wallet.mint, token::authority=game_wallet)]
    pub game_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint=game_wallet.mint, token::authority=player)]
    pub destination: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, seeds=[b"fee-vault", mint.key().as_ref()], bump, token::mint=mint, token::authority=config, token::token_program=token_program)]
    pub fee_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(init, payer=player, space=8+PayoutReceipt::INIT_SPACE, seeds=[b"payout", game_wallet.key().as_ref(), operation_id.as_ref()], bump)]
    pub receipt: Box<Account<'info, PayoutReceipt>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(operation_id: [u8; 16])]
pub struct OpenGameOverdraft<'info> {
    #[account(mut)] pub player: Signer<'info>,
    pub admin: Signer<'info>,
    #[account(seeds=[b"config"], bump=config.bump, has_one=admin @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds=[b"room", room.room_id.as_bytes(), room.mint.as_ref()], bump=room.bump)]
    pub room: Box<Account<'info, Room>>,
    #[account(constraint = mint.key() == room.mint @ EscrowError::MintMismatch)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, seeds=[b"vault", room.key().as_ref()], bump=room.vault_bump, address=room.vault, token::mint=room.mint, token::authority=room)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(seeds=[b"deposit", room.key().as_ref(), player.key().as_ref(), deposit.operation_id.as_ref()], bump=deposit.bump, has_one=room, has_one=player)]
    pub deposit: Box<Account<'info, Deposit>>,
    #[account(mut, seeds=[b"game-wallet", player.key().as_ref(), room.mint.as_ref()], bump=game_wallet.bump, has_one=player, constraint=game_wallet.mint==room.mint @ EscrowError::MintMismatch)]
    pub game_wallet: Box<Account<'info, GameWallet>>,
    #[account(seeds=[b"game-vault", game_wallet.key().as_ref()], bump=game_wallet.vault_bump, token::mint=game_wallet.mint, token::authority=game_wallet)]
    pub game_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(seeds=[b"credit-bank", room.mint.as_ref()], bump=bank.bump, constraint=bank.mint==room.mint @ EscrowError::MintMismatch)]
    pub bank: Box<Account<'info, CreditBank>>,
    #[account(mut, seeds=[b"credit-bank-vault", bank.key().as_ref()], bump=bank.vault_bump, token::mint=bank.mint, token::authority=bank)]
    pub bank_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(init, payer=player, space=8+GameOverdraft::INIT_SPACE, seeds=[b"overdraft", game_wallet.key().as_ref(), operation_id.as_ref()], bump)]
    pub loan: Box<Account<'info, GameOverdraft>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RepayGameOverdraft<'info> {
    pub admin: Signer<'info>,
    #[account(seeds=[b"config"], bump=config.bump, has_one=admin @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds=[b"game-wallet", game_wallet.player.as_ref(), game_wallet.mint.as_ref()], bump=game_wallet.bump)]
    pub game_wallet: Box<Account<'info, GameWallet>>,
    #[account(constraint = mint.key() == game_wallet.mint @ EscrowError::MintMismatch)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, seeds=[b"game-vault", game_wallet.key().as_ref()], bump=game_wallet.vault_bump, token::mint=game_wallet.mint, token::authority=game_wallet)]
    pub game_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(seeds=[b"credit-bank", game_wallet.mint.as_ref()], bump=bank.bump)]
    pub bank: Box<Account<'info, CreditBank>>,
    #[account(mut, seeds=[b"credit-bank-vault", bank.key().as_ref()], bump=bank.vault_bump, token::mint=bank.mint, token::authority=bank)]
    pub bank_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, seeds=[b"overdraft", game_wallet.key().as_ref(), loan.operation_id.as_ref()], bump=loan.bump, has_one=game_wallet, has_one=bank, constraint=game_wallet.active_loan==loan.key() @ CreditError::LoanClosed)]
    pub loan: Box<Account<'info, GameOverdraft>>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct CancelGameOverdraft<'info> {
    pub admin: Signer<'info>,
    #[account(seeds=[b"config"], bump=config.bump, has_one=admin @ EscrowError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds=[b"room", room.room_id.as_bytes(), room.mint.as_ref()], bump=room.bump)]
    pub room: Box<Account<'info, Room>>,
    #[account(constraint = mint.key() == room.mint @ EscrowError::MintMismatch)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, seeds=[b"vault", room.key().as_ref()], bump=room.vault_bump, address=room.vault, token::mint=room.mint, token::authority=room)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, seeds=[b"game-wallet", game_wallet.player.as_ref(), room.mint.as_ref()], bump=game_wallet.bump)]
    pub game_wallet: Box<Account<'info, GameWallet>>,
    #[account(seeds=[b"credit-bank", room.mint.as_ref()], bump=bank.bump)]
    pub bank: Box<Account<'info, CreditBank>>,
    #[account(mut, seeds=[b"credit-bank-vault", bank.key().as_ref()], bump=bank.vault_bump, token::mint=bank.mint, token::authority=bank)]
    pub bank_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, seeds=[b"overdraft", game_wallet.key().as_ref(), loan.operation_id.as_ref()], bump=loan.bump, has_one=game_wallet, has_one=bank, has_one=room, constraint=game_wallet.active_loan==loan.key() @ CreditError::LoanClosed)]
    pub loan: Box<Account<'info, GameOverdraft>>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[event]
pub struct GameWalletWithdrawn { pub game_wallet: Pubkey, pub operation_id: [u8; 16], pub gross: u64, pub fee_atoms: u64 }
#[event]
pub struct GamePayoutCredited { pub room: Pubkey, pub game_wallet: Pubkey, pub operation_id: [u8; 16], pub atoms: u64 }
#[event]
pub struct OverdraftFunded { pub loan: Pubkey, pub room: Pubkey, pub player: Pubkey, pub mint: Pubkey, pub operation_id: [u8; 16], pub principal: u64, pub interest: u64 }
#[event]
pub struct OverdraftRepaid { pub loan: Pubkey, pub principal: u64, pub interest: u64 }
#[event]
pub struct OverdraftCancelled { pub loan: Pubkey, pub principal_returned: u64 }

#[error_code(offset = 7000)]
pub enum CreditError {
    #[msg("Principal exceeds 20% of eligible unreserved game-wallet funds")] LimitExceeded,
    #[msg("Insufficient eligible game-wallet funds")] InsufficientEligible,
    #[msg("An overdraft is already open")] LoanAlreadyOpen,
    #[msg("Game wallet collateral is not fully backed")] UnbackedWallet,
    #[msg("Overdraft is no longer open")] LoanClosed,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_terms() {
        assert_eq!(terms(100_000_000, 20_000_000).unwrap(), (400_000, 20_400_000));
        assert_eq!(terms(5, 1).unwrap(), (1, 2));
        assert!(terms(100, 21).is_err());
        assert!(terms(0, 1).is_err());
        assert!(terms(100, 0).is_err());
        assert!(terms(u64::MAX, u64::MAX / 5).is_ok());
    }
}
