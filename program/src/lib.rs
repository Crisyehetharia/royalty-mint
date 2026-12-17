//! RoyaltyMint Market — bonding-curve AMM for Token-2022 creator tokens.
//!
//! One pool per mint. The pool PDA holds real SOL (lamports) and a vault
//! token account holds the token reserve. Price comes from a constant
//! product curve with virtual SOL reserves (like pump.fun-style curves):
//!
//!   x = virtual_sol + sol_reserve      (lamports)
//!   y = token_reserve                  (raw token units)
//!   buy  s SOL   -> tokens_out = y*s/(x+s)
//!   sell t token -> sol_out    = x*t/(y+t)   (t = amount actually received)
//!
//! Token-2022 transfer fees are NOT bypassed: every token leg goes through
//! TransferChecked, so the creator's fee is withheld by the token program
//! on buys (from the buyer) and sells (from the pool vault inflow).
//!
//! Instructions (1-byte tag + little-endian u64s):
//!   0 InitPool { token_amount, sol_amount, virtual_sol }
//!     accounts: creator(signer,w), mint, pool(w,PDA), vault(w,PDA),
//!               creator_token(w), token2022, system
//!   1 Buy { sol_in, min_tokens_out }
//!     accounts: user(signer,w), mint, pool(w), vault(w), user_token(w),
//!               token2022, system
//!   2 Sell { token_in, min_sol_out }
//!     accounts: user(signer,w), mint, pool(w), vault(w), user_token(w),
//!               token2022
//!
//! Every trade logs: RM_TRADE side=buy|sell sol=<lamports> tokens=<raw>
//! price_e12=<lamports per whole token * 1e12 / 1e9 ... see price_e12()>
//! so frontends can build real price candles from RPC history.

use solana_program::{
    account_info::{next_account_info, AccountInfo},
    entrypoint,
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
    msg,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction,
    sysvar::Sysvar,
};

entrypoint!(process_instruction);

pub const TOKEN_2022_ID: Pubkey =
    solana_program::pubkey!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const POOL_SEED: &[u8] = b"pool";
const VAULT_SEED: &[u8] = b"vault";
const STATE_LEN: usize = 128;
// State layout: magic(8) mint(32) creator(32) sol_reserve u64
//               token_reserve u64 virtual_sol u64 decimals u8 bump u8
const MAGIC: &[u8; 8] = b"RMPOOL01";

fn err(code: u32) -> ProgramError {
    ProgramError::Custom(code)
}

fn read_u64(data: &[u8], off: usize) -> Result<u64, ProgramError> {
    let b: [u8; 8] = data
        .get(off..off + 8)
        .ok_or(ProgramError::InvalidInstructionData)?
        .try_into()
        .unwrap();
    Ok(u64::from_le_bytes(b))
}

struct State {
    mint: Pubkey,
    creator: Pubkey,
    sol_reserve: u64,
    token_reserve: u64,
    virtual_sol: u64,
    decimals: u8,
    bump: u8,
}

fn load_state(pool: &AccountInfo, program_id: &Pubkey) -> Result<State, ProgramError> {
    if pool.owner != program_id {
        return Err(err(1));
    }
    let d = pool.data.borrow();
    if d.len() < STATE_LEN || &d[0..8] != MAGIC {
        return Err(err(2));
    }
    Ok(State {
        mint: Pubkey::new_from_array(d[8..40].try_into().unwrap()),
        creator: Pubkey::new_from_array(d[40..72].try_into().unwrap()),
        sol_reserve: read_u64(&d, 72)?,
        token_reserve: read_u64(&d, 80)?,
        virtual_sol: read_u64(&d, 88)?,
        decimals: d[96],
        bump: d[97],
    })
}

fn save_state(pool: &AccountInfo, s: &State) {
    let mut d = pool.data.borrow_mut();
    d[0..8].copy_from_slice(MAGIC);
    d[8..40].copy_from_slice(s.mint.as_ref());
    d[40..72].copy_from_slice(s.creator.as_ref());
    d[72..80].copy_from_slice(&s.sol_reserve.to_le_bytes());
    d[80..88].copy_from_slice(&s.token_reserve.to_le_bytes());
    d[88..96].copy_from_slice(&s.virtual_sol.to_le_bytes());
    d[96] = s.decimals;
    d[97] = s.bump;
}

/// Price in lamports per whole token, scaled by 1e6 (micro-lamports),
/// so sub-lamport prices stay representable in logs/frontends.
fn price_e6(s: &State) -> u128 {
    let x = (s.virtual_sol as u128) + (s.sol_reserve as u128);
    let y = s.token_reserve as u128;
    if y == 0 {
        return 0;
    }
    // lamports per raw unit = x/y; per whole token = x * 10^decimals / y
    x * 10u128.pow(s.decimals as u32) * 1_000_000 / y
}

fn token_amount(account: &AccountInfo) -> Result<u64, ProgramError> {
    let d = account.data.borrow();
    if d.len() < 72 {
        return Err(err(3));
    }
    read_u64(&d, 64) // SPL token account: mint(32) owner(32) amount u64
}

fn check_token_account(
    account: &AccountInfo,
    mint: &Pubkey,
    owner: &Pubkey,
) -> Result<(), ProgramError> {
    if account.owner != &TOKEN_2022_ID {
        return Err(err(4));
    }
    let d = account.data.borrow();
    if d.len() < 72
        || Pubkey::new_from_array(d[0..32].try_into().unwrap()) != *mint
        || Pubkey::new_from_array(d[32..64].try_into().unwrap()) != *owner
    {
        return Err(err(5));
    }
    Ok(())
}

fn transfer_checked_ix(
    source: &Pubkey,
    mint: &Pubkey,
    dest: &Pubkey,
    authority: &Pubkey,
    amount: u64,
    decimals: u8,
) -> Instruction {
    let mut data = Vec::with_capacity(10);
    data.push(12u8); // TransferChecked
    data.extend_from_slice(&amount.to_le_bytes());
    data.push(decimals);
    Instruction {
        program_id: TOKEN_2022_ID,
        accounts: vec![
            AccountMeta::new(*source, false),
            AccountMeta::new_readonly(*mint, false),
            AccountMeta::new(*dest, false),
            AccountMeta::new_readonly(*authority, true),
        ],
        data,
    }
}

fn derive(program_id: &Pubkey, seed: &[u8], mint: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[seed, mint.as_ref()], program_id)
}

fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    let (tag, rest) = data.split_first().ok_or(ProgramError::InvalidInstructionData)?;
    match tag {
        0 => init_pool(program_id, accounts, rest),
        1 => buy(program_id, accounts, rest),
        2 => sell(program_id, accounts, rest),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn init_pool(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let it = &mut accounts.iter();
    let creator = next_account_info(it)?;
    let mint = next_account_info(it)?;
    let pool = next_account_info(it)?;
    let vault = next_account_info(it)?;
    let creator_token = next_account_info(it)?;
    let token_program = next_account_info(it)?;
    let system_program = next_account_info(it)?;

    let token_amount_in = read_u64(data, 0)?;
    let sol_amount = read_u64(data, 8)?;
    let virtual_sol = read_u64(data, 16)?;
    if token_amount_in == 0 || virtual_sol == 0 {
        return Err(err(10));
    }
    if !creator.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if mint.owner != &TOKEN_2022_ID || token_program.key != &TOKEN_2022_ID {
        return Err(err(11));
    }
    let (pool_pda, pool_bump) = derive(program_id, POOL_SEED, mint.key);
    let (vault_pda, vault_bump) = derive(program_id, VAULT_SEED, mint.key);
    if *pool.key != pool_pda || *vault.key != vault_pda {
        return Err(err(12));
    }
    if pool.lamports() > 0 || !pool.data_is_empty() {
        return Err(err(13)); // pool already exists
    }
    check_token_account(creator_token, mint.key, creator.key)?;
    let decimals = {
        let d = mint.data.borrow();
        if d.len() < 45 {
            return Err(err(14));
        }
        d[44] // mint layout: mint_authority COption(36) supply u64(8) decimals u8
    };

    let rent = Rent::get()?;
    // Create pool state account (PDA signs).
    invoke_signed(
        &system_instruction::create_account(
            creator.key,
            pool.key,
            rent.minimum_balance(STATE_LEN),
            STATE_LEN as u64,
            program_id,
        ),
        &[creator.clone(), pool.clone(), system_program.clone()],
        &[&[POOL_SEED, mint.key.as_ref(), &[pool_bump]]],
    )?;
    // Create vault token account (165-byte base; Token-2022 extensions on
    // the mint may require extra space for withheld-fee extension — allocate
    // 512 bytes, rent-exempt, initialize_account3 tolerates extra space).
    const VAULT_LEN: usize = 512;
    invoke_signed(
        &system_instruction::create_account(
            creator.key,
            vault.key,
            rent.minimum_balance(VAULT_LEN),
            VAULT_LEN as u64,
            &TOKEN_2022_ID,
        ),
        &[creator.clone(), vault.clone(), system_program.clone()],
        &[&[VAULT_SEED, mint.key.as_ref(), &[vault_bump]]],
    )?;
    // InitializeAccount3 { owner = pool PDA }
    let mut init_data = vec![18u8];
    init_data.extend_from_slice(pool.key.as_ref());
    invoke(
        &Instruction {
            program_id: TOKEN_2022_ID,
            accounts: vec![
                AccountMeta::new(*vault.key, false),
                AccountMeta::new_readonly(*mint.key, false),
            ],
            data: init_data,
        },
        &[vault.clone(), mint.clone()],
    )?;

    // Seed SOL reserve.
    if sol_amount > 0 {
        invoke(
            &system_instruction::transfer(creator.key, pool.key, sol_amount),
            &[creator.clone(), pool.clone(), system_program.clone()],
        )?;
    }
    // Seed token reserve; creator fee is withheld on this transfer too,
    // so the real reserve is what actually landed in the vault.
    invoke(
        &transfer_checked_ix(
            creator_token.key,
            mint.key,
            vault.key,
            creator.key,
            token_amount_in,
            decimals,
        ),
        &[
            creator_token.clone(),
            mint.clone(),
            vault.clone(),
            creator.clone(),
        ],
    )?;
    let received = token_amount(vault)?;
    if received == 0 {
        return Err(err(15));
    }

    let state = State {
        mint: *mint.key,
        creator: *creator.key,
        sol_reserve: sol_amount,
        token_reserve: received,
        virtual_sol,
        decimals,
        bump: pool_bump,
    };
    save_state(pool, &state);
    msg!(
        "RM_POOL_INIT mint={} sol={} tokens={} virtual_sol={} price_e6={}",
        mint.key,
        sol_amount,
        received,
        virtual_sol,
        price_e6(&state)
    );
    Ok(())
}

fn buy(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let it = &mut accounts.iter();
    let user = next_account_info(it)?;
    let mint = next_account_info(it)?;
    let pool = next_account_info(it)?;
    let vault = next_account_info(it)?;
    let user_token = next_account_info(it)?;
    let token_program = next_account_info(it)?;
    let system_program = next_account_info(it)?;

    let sol_in = read_u64(data, 0)?;
    let min_tokens_out = read_u64(data, 8)?;
    if sol_in == 0 || !user.is_signer {
        return Err(err(20));
    }
    if token_program.key != &TOKEN_2022_ID {
        return Err(err(21));
    }
    let (pool_pda, _) = derive(program_id, POOL_SEED, mint.key);
    let (vault_pda, _) = derive(program_id, VAULT_SEED, mint.key);
    if *pool.key != pool_pda || *vault.key != vault_pda {
        return Err(err(22));
    }
    let mut state = load_state(pool, program_id)?;
    if state.mint != *mint.key {
        return Err(err(23));
    }
    check_token_account(vault, mint.key, pool.key)?;
    check_token_account(user_token, mint.key, user.key)?;
    if token_amount(vault)? != state.token_reserve {
        // Reserve drift (e.g. someone donated tokens to the vault):
        // trust the vault balance, it is the real reserve.
        state.token_reserve = token_amount(vault)?;
    }

    let x = state.virtual_sol as u128 + state.sol_reserve as u128;
    let y = state.token_reserve as u128;
    let tokens_out = (y * sol_in as u128 / (x + sol_in as u128)) as u64;
    if tokens_out == 0 || tokens_out < min_tokens_out || tokens_out >= state.token_reserve {
        return Err(err(24)); // slippage / dust / would drain the curve
    }

    // SOL in.
    invoke(
        &system_instruction::transfer(user.key, pool.key, sol_in),
        &[user.clone(), pool.clone(), system_program.clone()],
    )?;
    // Tokens out, signed by pool PDA. Creator transfer fee is withheld
    // from the buyer by Token-2022 — that is the royalty working.
    invoke_signed(
        &transfer_checked_ix(
            vault.key,
            mint.key,
            user_token.key,
            pool.key,
            tokens_out,
            state.decimals,
        ),
        &[vault.clone(), mint.clone(), user_token.clone(), pool.clone()],
        &[&[POOL_SEED, mint.key.as_ref(), &[state.bump]]],
    )?;

    state.sol_reserve = state.sol_reserve.checked_add(sol_in).ok_or(err(25))?;
    state.token_reserve -= tokens_out;
    save_state(pool, &state);
    msg!(
        "RM_TRADE side=buy mint={} sol={} tokens={} price_e6={} sol_reserve={} token_reserve={}",
        mint.key,
        sol_in,
        tokens_out,
        price_e6(&state),
        state.sol_reserve,
        state.token_reserve
    );
    Ok(())
}

fn sell(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let it = &mut accounts.iter();
    let user = next_account_info(it)?;
    let mint = next_account_info(it)?;
    let pool = next_account_info(it)?;
    let vault = next_account_info(it)?;
    let user_token = next_account_info(it)?;
    let token_program = next_account_info(it)?;

    let token_in = read_u64(data, 0)?;
    let min_sol_out = read_u64(data, 8)?;
    if token_in == 0 || !user.is_signer {
        return Err(err(30));
    }
    if token_program.key != &TOKEN_2022_ID {
        return Err(err(31));
    }
    let (pool_pda, _) = derive(program_id, POOL_SEED, mint.key);
    let (vault_pda, _) = derive(program_id, VAULT_SEED, mint.key);
    if *pool.key != pool_pda || *vault.key != vault_pda {
        return Err(err(32));
    }
    let mut state = load_state(pool, program_id)?;
    if state.mint != *mint.key {
        return Err(err(33));
    }
    check_token_account(vault, mint.key, pool.key)?;
    check_token_account(user_token, mint.key, user.key)?;
    state.token_reserve = token_amount(vault)?;

    // Tokens in first: creator fee is withheld, so price the amount that
    // actually arrived in the vault.
    let before = state.token_reserve;
    invoke(
        &transfer_checked_ix(
            user_token.key,
            mint.key,
            vault.key,
            user.key,
            token_in,
            state.decimals,
        ),
        &[user_token.clone(), mint.clone(), vault.clone(), user.clone()],
    )?;
    let received = token_amount(vault)? - before;
    if received == 0 {
        return Err(err(34));
    }

    let x = state.virtual_sol as u128 + state.sol_reserve as u128;
    let y = before as u128;
    let sol_out = (x * received as u128 / (y + received as u128)) as u64;
    if sol_out == 0 || sol_out < min_sol_out || sol_out > state.sol_reserve {
        return Err(err(35)); // slippage / dust / curve cannot pay (virtual SOL is not real)
    }

    // Pay SOL out of the pool PDA (program-owned account: move lamports).
    let rent_min = Rent::get()?.minimum_balance(STATE_LEN);
    if pool.lamports() < rent_min + sol_out {
        return Err(err(36));
    }
    **pool.try_borrow_mut_lamports()? -= sol_out;
    **user.try_borrow_mut_lamports()? += sol_out;

    state.sol_reserve -= sol_out;
    state.token_reserve = before + received;
    save_state(pool, &state);
    msg!(
        "RM_TRADE side=sell mint={} sol={} tokens={} price_e6={} sol_reserve={} token_reserve={}",
        mint.key,
        sol_out,
        received,
        price_e6(&state),
        state.sol_reserve,
        state.token_reserve
    );
    Ok(())
}
