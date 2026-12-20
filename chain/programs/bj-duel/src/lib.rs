//! Blackjack Duel on MagicBlock Ephemeral Rollups.
//!
//! Lifecycle: `create_game` + `join_game` (base layer) → `delegate_game` → play on the rollup
//! (`place_bet`, `commit_deck`, `reveal_card`, `act`, `timeout_stand`) → `end_game` (commit + undelegate).
//!
//! Rules live in the `bj-engine` crate, verified against the TypeScript engine by conformance vectors.
//! Cards stay hidden: the dealer publishes a hash commitment per card, then reveals them one at a time;
//! it cannot change a card after committing (see `game::card_commitment`).
use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::{commit, delegate, ephemeral};
use ephemeral_rollups_sdk::cpi::DelegateConfig;
use ephemeral_rollups_sdk::ephem::MagicIntentBundleBuilder;

pub mod game;
use anchor_lang::system_program::{self, Transfer};
use game::{Game, GameError, BETTING, FIRST_BET_SECS, FINISHED, SETTLED, WAITING};

declare_id!("5Q8gcqDsMrWMmS3KqBpL4nu7Fi8EcwFakknhneEkSh8Z");

pub const GAME_SEED: &[u8] = b"game";
pub const VAULT_SEED: &[u8] = b"vault";

#[error_code]
pub enum DuelError {
    #[msg("Wrong game status for this action")]
    WrongStatus,
    #[msg("Signer is not a player in this game")]
    NotAPlayer,
    #[msg("Bet is outside the allowed range")]
    BetOutOfRange,
    #[msg("Bet already placed this round")]
    AlreadyBet,
    #[msg("Card does not match the dealer's commitment")]
    BadCardProof,
    #[msg("The round is not waiting for a card")]
    NoCardNeeded,
    #[msg("Turn timer has not expired")]
    NotYetTimedOut,
    #[msg("Illegal move")]
    IllegalMove,
    #[msg("Not your turn")]
    NotYourTurn,
    #[msg("Only the dealer authority may do this")]
    NotDealer,
    #[msg("Invalid game settings")]
    BadSettings,
    #[msg("The dealer has not funded the house stake yet")]
    HouseNotFunded,
    #[msg("House stake is too small to cover player winnings")]
    HouseStakeTooSmall,
    #[msg("Amount overflows")]
    Overflow,
    #[msg("Account does not match the game")]
    WrongAccount,
}

fn map(e: GameError) -> Error {
    use bj_engine::EngineError as E;
    match e {
        GameError::WrongStatus => DuelError::WrongStatus,
        GameError::NotAPlayer => DuelError::NotAPlayer,
        GameError::BetOutOfRange => DuelError::BetOutOfRange,
        GameError::AlreadyBet => DuelError::AlreadyBet,
        GameError::BadCardProof => DuelError::BadCardProof,
        GameError::NoCardNeeded => DuelError::NoCardNeeded,
        GameError::NotYetTimedOut => DuelError::NotYetTimedOut,
        GameError::Engine(E::NotYourTurn) => DuelError::NotYourTurn,
        GameError::Engine(_) => DuelError::IllegalMove,
    }
    .into()
}

#[ephemeral]
#[program]
pub mod bj_duel {
    use super::*;

    /// Base layer. Seats the creator as player 0 and escrows their buy-in (`bankroll * lamports_per_chip`)
    /// in the game's vault. The dealer then calls `fund_house`, and the opponent calls `join_game`.
    pub fn create_game(
        ctx: Context<CreateGame>,
        game_id: u64,
        dealer: Pubkey,
        bankroll: u64,
        min_bet: u64,
        max_bet: u64,
        max_rounds: u16,
        lamports_per_chip: u64,
        house_stake: u64,
    ) -> Result<()> {
        require!(
            min_bet >= 1 && max_bet >= min_bet && bankroll >= min_bet && max_rounds >= 1 && lamports_per_chip >= 1,
            DuelError::BadSettings
        );
        // The house must be able to cover each player doubling their buy-in.
        let buy_in = bankroll.checked_mul(lamports_per_chip).ok_or(DuelError::Overflow)?;
        require!(house_stake >= buy_in.checked_mul(2).ok_or(DuelError::Overflow)?, DuelError::HouseStakeTooSmall);
        pay_into_vault(&ctx.accounts.creator, &ctx.accounts.vault, &ctx.accounts.system_program, buy_in)?;
        let mut g = ctx.accounts.game.load_init()?;
        g.players[0] = ctx.accounts.creator.key();
        g.dealer = dealer;
        g.bankrolls = [bankroll, bankroll];
        g.lamports_per_chip = lamports_per_chip;
        g.house_stake = house_stake;
        g.min_bet = min_bet;
        g.max_bet = max_bet;
        g.max_rounds = max_rounds;
        g.game_id = game_id;
        g.status = WAITING;
        g.bump = ctx.bumps.game;
        Ok(())
    }

    /// Base layer. The dealer escrows the house stake. Required before anyone can join.
    pub fn fund_house(ctx: Context<FundHouse>) -> Result<()> {
        let mut g = ctx.accounts.game.load_mut()?;
        require!(g.status == WAITING && g.house_funded == 0, DuelError::WrongStatus);
        require_keys_eq!(g.dealer, ctx.accounts.dealer.key(), DuelError::NotDealer);
        pay_into_vault(&ctx.accounts.dealer, &ctx.accounts.vault, &ctx.accounts.system_program, g.house_stake)?;
        g.house_funded = 1;
        Ok(())
    }

    /// Base layer, before anyone has joined: returns every deposit and closes the game.
    pub fn cancel_game(ctx: Context<Cancel>) -> Result<()> {
        let mut g = ctx.accounts.game.load_mut()?;
        require!(g.status == WAITING, DuelError::WrongStatus);
        let who = ctx.accounts.caller.key();
        require!(who == g.players[0] || who == g.dealer, DuelError::NotAPlayer);
        let buy_in = g.bankrolls[0] * g.lamports_per_chip;
        let house = if g.house_funded == 1 { g.house_stake } else { 0 };
        let vault = ctx.accounts.vault.lamports();
        require!(vault >= buy_in + house, DuelError::WrongAccount);
        // seat 0 gets their buy-in, the dealer the rest (the house stake, if it was posted)
        let out = [buy_in, 0, vault - buy_in]; // seat 1 is empty, so no one is paid in slot 1
        g.status = SETTLED;
        let id = g.game_id;
        drop(g);
        let a = &ctx.accounts;
        pay_out(&a.vault, &a.system_program, [a.player0.to_account_info(), a.dealer.to_account_info(), a.dealer.to_account_info()], id, out)
    }

    /// Base layer, after `end_game` returned the account: pays every party according to the final bankrolls.
    /// Permissionless; recipients are fixed by the game account.
    pub fn settle(ctx: Context<Settle>) -> Result<()> {
        let mut g = ctx.accounts.game.load_mut()?;
        require!(g.status == FINISHED, DuelError::WrongStatus);
        let out = g.payouts(ctx.accounts.vault.lamports());
        g.status = SETTLED;
        let id = g.game_id;
        drop(g);
        let a = &ctx.accounts;
        pay_out(&a.vault, &a.system_program, [a.player0.to_account_info(), a.player1.to_account_info(), a.dealer.to_account_info()], id, out)
    }

    /// Rollup. Anyone may end a game whose clock ran out on a move the engine cannot make for the stalled
    /// party (a missing bet, or the dealer not committing/revealing). The unfinished round is discarded.
    pub fn abort_stalled(ctx: Context<Play>) -> Result<()> {
        let mut g = ctx.accounts.game.load_mut()?;
        let now = Clock::get()?.unix_timestamp;
        g.abort_stalled(now).map_err(map)
    }

    /// Base layer. Seats the opponent (escrowing their buy-in) and opens betting.
    pub fn join_game(ctx: Context<JoinGame>) -> Result<()> {
        let mut g = ctx.accounts.game.load_mut()?;
        require!(g.status == WAITING, DuelError::WrongStatus);
        require!(g.house_funded == 1, DuelError::HouseNotFunded);
        let buy_in = g.bankrolls[1] * g.lamports_per_chip; // checked at create_game
        pay_into_vault(&ctx.accounts.opponent, &ctx.accounts.vault, &ctx.accounts.system_program, buy_in)?;
        g.turn_deadline = Clock::get()?.unix_timestamp + FIRST_BET_SECS;
        require_keys_neq!(g.players[0], ctx.accounts.opponent.key(), DuelError::NotAPlayer);
        g.players[1] = ctx.accounts.opponent.key();
        g.status = BETTING;
        Ok(())
    }

    /// Base layer. Hands the game account to the rollup. Anyone may pay for it once both players are seated.
    pub fn delegate_game(ctx: Context<DelegateGame>, game_id: u64) -> Result<()> {
        {
            // Read the status straight from the bytes: the account is untyped because delegation changes its owner.
            let data = ctx.accounts.pda.try_borrow_data()?;
            let size = core::mem::size_of::<Game>();
            require!(data.len() >= 8 + size && data[..8] == *Game::DISCRIMINATOR, DuelError::WrongStatus);
            let g: &Game = bytemuck::try_from_bytes(&data[8..8 + size]).map_err(|_| error!(DuelError::WrongStatus))?;
            require!(g.status == BETTING, DuelError::WrongStatus);
        }
        ctx.accounts.delegate_pda(
            &ctx.accounts.payer,
            &[GAME_SEED, &game_id.to_le_bytes()],
            DelegateConfig { validator: ctx.remaining_accounts.first().map(|a| a.key()), ..Default::default() },
        )?;
        Ok(())
    }

    // ---- rollup instructions ----

    /// A player authorises a throwaway key to bet and act for them in this game. It can do nothing else:
    /// payouts always go to the player's own key. Callable on either layer, by the player only.
    pub fn set_session(ctx: Context<Play>, key: Pubkey) -> Result<()> {
        let mut g = ctx.accounts.game.load_mut()?;
        let me = g.player_index(&ctx.accounts.signer.key()).map_err(map)?;
        g.session_keys[me] = key;
        Ok(())
    }

    pub fn place_bet(ctx: Context<Play>, amount: u64) -> Result<()> {
        let mut g = ctx.accounts.game.load_mut()?;
        let me = g.seat_for_play(&ctx.accounts.signer.key()).map_err(map)?;
        let now = Clock::get()?.unix_timestamp;
        g.place_bet(me, amount, now).map_err(map)
    }

    /// Dealer publishes the Merkle root of this round's 52 per-card commitments (52 hashes would not fit in a
    /// transaction; a root plus a 6-hash proof per reveal does).
    pub fn commit_deck(ctx: Context<Play>, root: [u8; 32]) -> Result<()> {
        let mut g = ctx.accounts.game.load_mut()?;
        require_keys_eq!(g.dealer, ctx.accounts.signer.key(), DuelError::NotDealer);
        let now = Clock::get()?.unix_timestamp;
        g.commit_deck(root, now).map_err(map)
    }

    /// Dealer reveals the next card with its salt and Merkle proof; checked against the committed root.
    pub fn reveal_card(ctx: Context<Play>, card: u8, salt: [u8; 32], proof: Vec<[u8; 32]>) -> Result<()> {
        let mut g = ctx.accounts.game.load_mut()?;
        require_keys_eq!(g.dealer, ctx.accounts.signer.key(), DuelError::NotDealer);
        let now = Clock::get()?.unix_timestamp;
        g.reveal_card(card, &salt, &proof, now).map_err(map)
    }

    /// `action`: 0 hit, 1 stand, 2 double, 3 split.
    pub fn act(ctx: Context<Play>, action: u8) -> Result<()> {
        let mut g = ctx.accounts.game.load_mut()?;
        let me = g.seat_for_play(&ctx.accounts.signer.key()).map_err(map)?;
        let now = Clock::get()?.unix_timestamp;
        g.act(me, action, now).map_err(map)
    }

    /// Dealer stands for a player whose turn timer expired.
    pub fn timeout_stand(ctx: Context<Play>) -> Result<()> {
        let mut g = ctx.accounts.game.load_mut()?;
        require_keys_eq!(g.dealer, ctx.accounts.signer.key(), DuelError::NotDealer);
        let now = Clock::get()?.unix_timestamp;
        g.timeout_stand(now).map_err(map)
    }

    /// Rollup. Once the game is finished, commits the final state to Solana and returns the account.
    pub fn end_game(ctx: Context<EndGame>) -> Result<()> {
        {
            let g = ctx.accounts.game.load()?;
            require!(g.status == FINISHED, DuelError::WrongStatus);
            g.player_index(&ctx.accounts.signer.key()).map_err(map).or_else(|e| {
                if g.dealer == ctx.accounts.signer.key() { Ok(0) } else { Err(e) }
            })?;
        }
        ctx.accounts.game.exit(&crate::ID)?;
        MagicIntentBundleBuilder::new(
            ctx.accounts.signer.to_account_info(),
            ctx.accounts.magic_context.to_account_info(),
            ctx.accounts.magic_program.to_account_info(),
        )
        .commit_and_undelegate(&[ctx.accounts.game.to_account_info()])
        .build_and_invoke()?;
        Ok(())
    }
}

fn vault_seeds<'a>(game_id: &'a [u8; 8], bump: &'a [u8; 1]) -> [&'a [u8]; 3] {
    [VAULT_SEED, game_id, bump]
}

fn pay_into_vault<'info>(
    from: &Signer<'info>,
    vault: &SystemAccount<'info>,
    sys: &Program<'info, System>,
    lamports: u64,
) -> Result<()> {
    system_program::transfer(
        CpiContext::new(sys.key(), Transfer { from: from.to_account_info(), to: vault.to_account_info() }),
        lamports,
    )
}

/// Pays `out[i]` lamports from the vault PDA to `to[i]`.
fn pay_out<'info>(
    vault: &SystemAccount<'info>,
    sys: &Program<'info, System>,
    to: [AccountInfo<'info>; 3],
    game_id: u64,
    out: [u64; 3],
) -> Result<()> {
    let id = game_id.to_le_bytes();
    let bump = [Pubkey::find_program_address(&[VAULT_SEED, &id], &crate::ID).1];
    let seeds = vault_seeds(&id, &bump);
    let signer: &[&[&[u8]]] = &[&seeds];
    for (dest, amount) in to.into_iter().zip(out) {
        if amount > 0 {
            system_program::transfer(
                CpiContext::new_with_signer(sys.key(), Transfer { from: vault.to_account_info(), to: dest }, signer),
                amount,
            )?;
        }
    }
    Ok(())
}

#[derive(Accounts)]
#[instruction(game_id: u64)]
pub struct CreateGame<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(
        init,
        payer = creator,
        space = 8 + core::mem::size_of::<Game>(),
        seeds = [GAME_SEED, &game_id.to_le_bytes()],
        bump
    )]
    pub game: AccountLoader<'info, Game>,
    #[account(mut, seeds = [VAULT_SEED, &game_id.to_le_bytes()], bump)]
    pub vault: SystemAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct JoinGame<'info> {
    #[account(mut)]
    pub opponent: Signer<'info>,
    #[account(mut)]
    pub game: AccountLoader<'info, Game>,
    #[account(mut, seeds = [VAULT_SEED, &game.load()?.game_id.to_le_bytes()], bump)]
    pub vault: SystemAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FundHouse<'info> {
    #[account(mut)]
    pub dealer: Signer<'info>,
    #[account(mut)]
    pub game: AccountLoader<'info, Game>,
    #[account(mut, seeds = [VAULT_SEED, &game.load()?.game_id.to_le_bytes()], bump)]
    pub vault: SystemAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// Used by `settle` and `cancel_game`: the game, its vault, and the three payees (checked against the game).
#[derive(Accounts)]
pub struct Settle<'info> {
    pub caller: Signer<'info>,
    #[account(mut)]
    pub game: AccountLoader<'info, Game>,
    #[account(mut, seeds = [VAULT_SEED, &game.load()?.game_id.to_le_bytes()], bump)]
    pub vault: SystemAccount<'info>,
    #[account(mut, address = game.load()?.players[0] @ DuelError::WrongAccount)]
    /// CHECK: address is pinned to the game's recorded key.
    pub player0: UncheckedAccount<'info>,
    #[account(mut, address = game.load()?.players[1] @ DuelError::WrongAccount)]
    /// CHECK: address is pinned to the game's recorded key.
    pub player1: UncheckedAccount<'info>,
    #[account(mut, address = game.load()?.dealer @ DuelError::WrongAccount)]
    /// CHECK: address is pinned to the game's recorded key.
    pub dealer: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// `cancel_game`: like `Settle`, without seat 1 (nobody has joined, and the empty seat is the System Program's key).
#[derive(Accounts)]
pub struct Cancel<'info> {
    pub caller: Signer<'info>,
    #[account(mut)]
    pub game: AccountLoader<'info, Game>,
    #[account(mut, seeds = [VAULT_SEED, &game.load()?.game_id.to_le_bytes()], bump)]
    pub vault: SystemAccount<'info>,
    /// CHECK: address is pinned to the game's recorded key.
    #[account(mut, address = game.load()?.players[0] @ DuelError::WrongAccount)]
    pub player0: UncheckedAccount<'info>,
    /// CHECK: address is pinned to the game's recorded key.
    #[account(mut, address = game.load()?.dealer @ DuelError::WrongAccount)]
    pub dealer: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
#[instruction(game_id: u64)]
pub struct DelegateGame<'info> {
    pub payer: Signer<'info>,
    /// CHECK: the game PDA being delegated; seeds are enforced by `delegate_pda`.
    #[account(mut, del)]
    pub pda: AccountInfo<'info>,
}

#[derive(Accounts)]
pub struct Play<'info> {
    pub signer: Signer<'info>,
    #[account(mut)]
    pub game: AccountLoader<'info, Game>,
}

#[commit]
#[derive(Accounts)]
pub struct EndGame<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,
    #[account(mut)]
    pub game: AccountLoader<'info, Game>,
}
