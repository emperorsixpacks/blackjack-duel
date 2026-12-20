//! Binds one MagicBlock VRF result to one Blackjack Duel match.
//!
//! The game server first publishes `commitment = SHA256(secret ‖ matchId)`, then calls
//! `request_randomness(commitment)`. The VRF oracle later calls `callback_randomness`, which stores the
//! 32 random bytes in a PDA derived from the commitment. Anyone can read that PDA to check the `vrf`
//! value in a match transcript (see docs/FAIRNESS.md).
use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::{
    anchor::{vrf, vrf_callback},
    vrf::{
        consts::program_identity_pubkey,
        instructions::{create_request_randomness_ix_const, RequestRandomnessParams},
        types::SerializableAccountMeta,
    },
};

declare_id!("HyqAohhUJbGgCmSzzsxX1HPgipyoqQfjnERyBb5Mhpr3");

pub const MATCH_SEED: &[u8] = b"match";
const PROGRAM_IDENTITY: Pubkey = program_identity_pubkey(&crate::ID);

#[program]
pub mod bj_vrf {
    use super::*;

    /// Reserve the result account for `commitment` and ask the oracle for randomness.
    pub fn request_randomness(ctx: Context<RequestRandomness>, commitment: [u8; 32]) -> Result<()> {
        let m = &mut ctx.accounts.match_randomness;
        m.commitment = commitment;
        m.requester = ctx.accounts.payer.key();
        m.fulfilled = false;
        m.randomness = [0u8; 32];
        m.bump = ctx.bumps.match_randomness;

        let ix = create_request_randomness_ix_const(
            RequestRandomnessParams {
                payer: ctx.accounts.payer.key(),
                oracle_queue: ctx.accounts.oracle_queue.key(),
                callback_program_id: ID,
                callback_discriminator: instruction::CallbackRandomness::DISCRIMINATOR.to_vec(),
                // Binds the VRF request to this match.
                caller_seed: commitment,
                // The only account the oracle may write through the callback.
                accounts_metas: Some(vec![SerializableAccountMeta {
                    pubkey: ctx.accounts.match_randomness.key(),
                    is_signer: false,
                    is_writable: true,
                }]),
                callback_args: None,
            },
            PROGRAM_IDENTITY,
        );
        ctx.accounts
            .invoke_signed_vrf(&ctx.accounts.payer.to_account_info(), &ix)?;
        Ok(())
    }

    /// Called by the VRF program (scoped identity enforced by `#[vrf_callback]`). Writes once.
    pub fn callback_randomness(ctx: Context<CallbackRandomness>, randomness: [u8; 32]) -> Result<()> {
        let m = &mut ctx.accounts.match_randomness;
        require!(!m.fulfilled, BjVrfError::AlreadyFulfilled);
        m.randomness = randomness;
        m.fulfilled = true;
        Ok(())
    }
}

#[vrf]
#[derive(Accounts)]
#[instruction(commitment: [u8; 32])]
pub struct RequestRandomness<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        init,
        payer = payer,
        space = MatchRandomness::SPACE,
        seeds = [MATCH_SEED, commitment.as_ref()],
        bump
    )]
    pub match_randomness: Account<'info, MatchRandomness>,
    /// CHECK: the oracle queue; restricted to MagicBlock's default base-layer queues (devnet/mainnet or local).
    #[account(
        mut,
        constraint = oracle_queue.key() == ephemeral_rollups_sdk::vrf::consts::DEFAULT_QUEUE
            || oracle_queue.key() == ephemeral_rollups_sdk::vrf::consts::DEFAULT_TEST_QUEUE
    )]
    pub oracle_queue: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct CallbackRandomness<'info> {
    #[account(mut, seeds = [MATCH_SEED, match_randomness.commitment.as_ref()], bump = match_randomness.bump)]
    pub match_randomness: Account<'info, MatchRandomness>,
}

#[account]
pub struct MatchRandomness {
    pub commitment: [u8; 32],
    pub requester: Pubkey,
    pub randomness: [u8; 32],
    pub fulfilled: bool,
    pub bump: u8,
}

impl MatchRandomness {
    /// discriminator + commitment + requester + randomness + fulfilled + bump
    pub const SPACE: usize = 8 + 32 + 32 + 32 + 1 + 1;
}

#[error_code]
pub enum BjVrfError {
    #[msg("Randomness for this match was already delivered")]
    AlreadyFulfilled,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn space_matches_serialized_size() {
        let m = MatchRandomness { commitment: [1; 32], requester: Pubkey::new_unique(), randomness: [2; 32], fulfilled: true, bump: 255 };
        let mut data = Vec::new();
        m.try_serialize(&mut data).unwrap();
        assert_eq!(data.len(), MatchRandomness::SPACE);
    }

    #[test]
    fn result_pda_depends_only_on_the_commitment() {
        let a = Pubkey::find_program_address(&[MATCH_SEED, &[1u8; 32]], &ID).0;
        let b = Pubkey::find_program_address(&[MATCH_SEED, &[2u8; 32]], &ID).0;
        assert_ne!(a, b);
        assert_eq!(a, Pubkey::find_program_address(&[MATCH_SEED, &[1u8; 32]], &ID).0);
    }

    #[test]
    fn request_and_callback_identities_are_the_two_expected_pdas() {
        use ephemeral_rollups_sdk::vrf::consts::{IDENTITY, VRF_PROGRAM_ID};
        // Request side: our program signs with its own identity PDA.
        assert_eq!(PROGRAM_IDENTITY, Pubkey::find_program_address(&[IDENTITY], &ID).0);
        // Callback side: only the VRF program, via the identity scoped to THIS program, may call us.
        let vrf_program = Pubkey::new_from_array(VRF_PROGRAM_ID.to_bytes());
        let scoped = Pubkey::find_program_address(&[b"identity", ID.as_ref()], &vrf_program).0;
        assert_eq!(CallbackRandomness::__VRF_PROGRAM_IDENTITY, scoped);
        // ...and never the deprecated global identity.
        let legacy = Pubkey::from_str_const("9irBy75QS2BN81FUgXuHcjqceJJRuc9oDkAe8TKVvvAw");
        assert_ne!(CallbackRandomness::__VRF_PROGRAM_IDENTITY, legacy);
    }
}
