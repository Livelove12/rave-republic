//! Exact-amount custody accepts only transfer-inert Token-2022 extensions.
use anchor_lang::prelude::*;
use anchor_spl::token_interface::{self, spl_token_2022, TransferChecked};
use spl_token_2022::extension::{BaseStateWithExtensions, ExtensionType, StateWithExtensions};
pub use anchor_spl::token_interface::close_account;

pub fn validate_mint(mint: &AccountInfo) -> Result<()> {
    require!(
        *mint.owner == anchor_spl::token::ID || *mint.owner == spl_token_2022::ID,
        crate::EscrowError::TokenProgramMismatch
    );
    let data = mint.try_borrow_data()?;
    let state = StateWithExtensions::<spl_token_2022::state::Mint>::unpack(&data)?;
    require!(state.base.decimals <= 18, crate::EscrowError::UnsupportedTokenExtension);
    for extension in state.get_extension_types()? {
        require!(matches!(extension, ExtensionType::MetadataPointer | ExtensionType::TokenMetadata),
            crate::EscrowError::UnsupportedTokenExtension);
    }
    Ok(())
}

fn validate_account(account: &AccountInfo, program: &Pubkey) -> Result<()> {
    require_keys_eq!(*account.owner, *program, crate::EscrowError::TokenProgramMismatch);
    let data = account.try_borrow_data()?;
    let state = StateWithExtensions::<spl_token_2022::state::Account>::unpack(&data)?;
    for extension in state.get_extension_types()? {
        require!(extension == ExtensionType::ImmutableOwner, crate::EscrowError::UnsupportedTokenExtension);
    }
    Ok(())
}

pub fn transfer_checked<'info>(
    ctx: CpiContext<'_, '_, '_, 'info, TransferChecked<'info>>,
    amount: u64,
    decimals: u8,
) -> Result<()> {
    validate_mint(&ctx.accounts.mint)?;
    require_keys_eq!(*ctx.accounts.mint.owner, ctx.program.key(), crate::EscrowError::TokenProgramMismatch);
    validate_account(&ctx.accounts.from, ctx.program.key)?;
    validate_account(&ctx.accounts.to, ctx.program.key)?;
    require_keys_neq!(ctx.accounts.from.key(), ctx.accounts.to.key(), crate::EscrowError::CustodyLoop);
    token_interface::transfer_checked(ctx, amount, decimals)
}
