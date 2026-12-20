//! Spike: can a MagicBlock TEE rollup deliver VRF randomness into a delegated account, and can that account
//! be made unreadable to everyone? Not part of the game.
use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;
use ephemeral_rollups_sdk::access_control::instructions::CreateEphemeralPermissionCpi;
use ephemeral_rollups_sdk::access_control::structs::EphemeralMembersArgs;
use ephemeral_rollups_sdk::anchor::{commit, delegate, ephemeral, vrf, vrf_callback};
use ephemeral_rollups_sdk::ephem::MagicIntentBundleBuilder;
use ephemeral_rollups_sdk::cpi::DelegateConfig;
use ephemeral_rollups_sdk::vrf::{
    consts::{program_identity_pubkey, DEFAULT_EPHEMERAL_QUEUE},
    instructions::{create_request_randomness_ix_const, RequestRandomnessParams},
    types::SerializableAccountMeta,
};

declare_id!("EcqbtN8TYdKWQT42h836rgKDK1tgVNnP6G5fwSCKvTqD");

pub const SEED: &[u8] = b"seed";
pub const PUB: &[u8] = b"pub";
const PROGRAM_IDENTITY: Pubkey = program_identity_pubkey(&crate::ID);

#[ephemeral]
#[program]
pub mod tee_spike {
    use super::*;

    pub fn init(ctx: Context<Init>, _id: u64) -> Result<()> {
        // the seed PDA pays rent for its own permission account later, so it needs lamports of its own
        anchor_lang::system_program::transfer(
            CpiContext::new(ctx.accounts.system_program.key(), anchor_lang::system_program::Transfer {
                from: ctx.accounts.payer.to_account_info(), to: ctx.accounts.seed.to_account_info(),
            }),
            10_000_000,
        )?;
        ctx.accounts.out.value = [0; 32];
        let s = &mut ctx.accounts.seed;
        s.seed = [0; 32];
        s.ready = false;
        s.bump = ctx.bumps.seed;
        Ok(())
    }

    pub fn delegate_seed(ctx: Context<DelegateSeed>, id: u64) -> Result<()> {
        ctx.accounts.delegate_pda(
            &ctx.accounts.payer,
            &[SEED, &id.to_le_bytes()],
            DelegateConfig { validator: ctx.remaining_accounts.first().map(|a| a.key()), ..Default::default() },
        )?;
        Ok(())
    }

    /// Runs inside the rollup: asks the oracle for randomness, delivered to `callback`.
    pub fn request(ctx: Context<Request>, id: u64) -> Result<()> {
        let ix = create_request_randomness_ix_const(
            RequestRandomnessParams {
                payer: ctx.accounts.payer.key(),
                oracle_queue: ctx.accounts.oracle_queue.key(),
                callback_program_id: ID,
                callback_discriminator: instruction::Callback::DISCRIMINATOR.to_vec(),
                caller_seed: [id.to_le_bytes(), [0; 8], [0; 8], [0; 8]].concat().try_into().unwrap(),
                accounts_metas: Some(vec![SerializableAccountMeta { pubkey: ctx.accounts.seed.key(), is_signer: false, is_writable: true }]),
                callback_args: None,
            },
            PROGRAM_IDENTITY,
        );
        ctx.accounts.invoke_signed_vrf(&ctx.accounts.payer.to_account_info(), &ix)?;
        Ok(())
    }

    pub fn delegate_out(ctx: Context<DelegateOut>, id: u64) -> Result<()> {
        ctx.accounts.delegate_pda(
            &ctx.accounts.payer,
            &[PUB, &id.to_le_bytes()],
            DelegateConfig { validator: ctx.remaining_accounts.first().map(|a| a.key()), ..Default::default() },
        )?;
        Ok(())
    }

    /// Runs inside the rollup: nobody (members list empty) may read the seed account any more.
    pub fn make_private(ctx: Context<MakePrivate>, id: u64) -> Result<()> {
        let bump = ctx.accounts.seed.bump;
        let seeds: &[&[u8]] = &[SEED, &id.to_le_bytes(), &[bump]];
        let seed_ai = ctx.accounts.seed.to_account_info();
        CreateEphemeralPermissionCpi {
            permissioned_account: seed_ai.clone(),
            permission: ctx.accounts.permission.to_account_info(),
            payer: seed_ai,
            vault: ctx.accounts.vault.to_account_info(),
            magic_program: ctx.accounts.magic_program.to_account_info(),
            permission_program: ctx.accounts.permission_program.to_account_info(),
            args: EphemeralMembersArgs { is_private: true, members: vec![] },
        }
        .invoke_signed(&[seeds])?;
        Ok(())
    }

    /// The program reads the private seed and publishes only a derived value.
    pub fn derive_public(ctx: Context<Derive>, _id: u64) -> Result<()> {
        require!(ctx.accounts.seed.ready, SpikeError::NotReady);
        ctx.accounts.out.value = hashv(&[b"spike/card/v1".as_slice(), &ctx.accounts.seed.seed]).to_bytes();
        Ok(())
    }

    /// Commit both accounts back to the base layer and undelegate them.
    pub fn finish(ctx: Context<Finish>) -> Result<()> {
        ctx.accounts.seed.exit(&crate::ID)?;
        ctx.accounts.out.exit(&crate::ID)?;
        MagicIntentBundleBuilder::new(
            ctx.accounts.payer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit_and_undelegate(&[ctx.accounts.seed.to_account_info(), ctx.accounts.out.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }

    pub fn callback(ctx: Context<Callback>, randomness: [u8; 32]) -> Result<()> {
        let s = &mut ctx.accounts.seed;
        s.seed = randomness;
        s.ready = true;
        Ok(())
    }
}

#[derive(Accounts)]
#[instruction(id: u64)]
pub struct Init<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, space = 8 + 32 + 2, seeds = [SEED, &id.to_le_bytes()], bump)]
    pub seed: Account<'info, Seed>,
    #[account(init, payer = payer, space = 8 + 32, seeds = [PUB, &id.to_le_bytes()], bump)]
    pub out: Account<'info, Out>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
#[instruction(id: u64)]
pub struct DelegateSeed<'info> {
    pub payer: Signer<'info>,
    /// CHECK: delegated PDA
    #[account(mut, del)]
    pub pda: AccountInfo<'info>,
}

#[delegate]
#[derive(Accounts)]
#[instruction(id: u64)]
pub struct DelegateOut<'info> {
    pub payer: Signer<'info>,
    /// CHECK: delegated PDA
    #[account(mut, del)]
    pub pda: AccountInfo<'info>,
}

#[derive(Accounts)]
#[instruction(id: u64)]
pub struct MakePrivate<'info> {
    #[account(mut, seeds = [SEED, &id.to_le_bytes()], bump = seed.bump)]
    pub seed: Account<'info, Seed>,
    /// CHECK: permission PDA, checked by the permission program
    #[account(mut)]
    pub permission: UncheckedAccount<'info>,
    /// CHECK: ephemeral rent vault
    #[account(mut)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: the magic program
    pub magic_program: UncheckedAccount<'info>,
    /// CHECK: the permission program
    pub permission_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(id: u64)]
pub struct Derive<'info> {
    #[account(seeds = [SEED, &id.to_le_bytes()], bump = seed.bump)]
    pub seed: Account<'info, Seed>,
    #[account(mut, seeds = [PUB, &id.to_le_bytes()], bump)]
    pub out: Account<'info, Out>,
}

#[commit]
#[derive(Accounts)]
pub struct Finish<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub seed: Account<'info, Seed>,
    #[account(mut)]
    pub out: Account<'info, Out>,
}

#[vrf]
#[derive(Accounts)]
#[instruction(id: u64)]
pub struct Request<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [SEED, &id.to_le_bytes()], bump = seed.bump)]
    pub seed: Account<'info, Seed>,
    /// CHECK: the rollup's default oracle queue
    #[account(mut, address = DEFAULT_EPHEMERAL_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct Callback<'info> {
    #[account(mut)]
    pub seed: Account<'info, Seed>,
}

#[account]
pub struct Seed {
    pub seed: [u8; 32],
    pub ready: bool,
    pub bump: u8,
}

#[account]
pub struct Out {
    pub value: [u8; 32],
}

#[error_code]
pub enum SpikeError {
    #[msg("seed not delivered yet")]
    NotReady,
}
