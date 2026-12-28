# Lasso

AI agents earn their spending limit.

Lasso is a vault you own. An AI agent can pay from it, but only to addresses you approved and only up to a daily limit. The limit starts small, grows while the agent keeps your rules, and shrinks when it breaks one. It runs on Robinhood Chain.

[Website](https://lassovault.xyz) · [App](https://lassovault.xyz/app) · [Docs](https://lassovault.xyz/docs) · [Proof](https://lassovault.xyz/proof) · [X](https://x.com/lassovaultxyz)

This repository holds the contracts, their tests and an example agent. The website code is not here.

## Status

| | |
|---|---|
| Contracts | Live on Robinhood Chain mainnet (chain ID 4663) |
| Audit | **Not audited.** Only use amounts you can afford to lose |
| Token | Not launched. The ticker will be $LASSO, contract address coming soon |

The factory address below creates vaults. **It is not a token.** Until a token address is posted on [lassovault.xyz/token](https://lassovault.xyz/token), any token using our name is not ours.

## How the limit moves

- **Clean day:** nothing was blocked and the agent used at least a quarter of its limit. After the number of clean days you chose, the limit doubles, up to your ceiling.
- **Blocked request:** no money moves. The limit halves, but never below where it started, and the clean day count goes back to zero.
- **Three strikes:** the agent is paused until you resume it. A clean day clears the strikes.
- **Quiet day:** nothing changes.

Days change at 00:00 UTC. You can pause or revoke an agent, or withdraw, at any time.

## Second key

The owner can add a post-quantum key: LMS signatures from RFC 8554, checked in `contracts/Lms.sol`. After that, withdrawing or giving an agent more room needs both the wallet and the second key. Pausing and revoking still need only the wallet.

It protects the owner's commands to the vault. It does not protect the chain, the stablecoin or the agent's own wallet, which still use today's cryptography. If the key is lost, the wallet can remove it after 30 days.

## Contracts

| File | What it does |
|---|---|
| [`contracts/LassoVault.sol`](contracts/LassoVault.sol) | Holds the funds and enforces the rules |
| [`contracts/LassoFactory.sol`](contracts/LassoFactory.sol) | Creates vaults |
| [`contracts/Lms.sol`](contracts/Lms.sol) | Checks second-key signatures |

Factory: [`0xd3988d9ca324d7c657def94f08bb12bdf3a401c7`](https://robinhoodchain.blockscout.com/address/0xd3988d9ca324d7c657def94f08bb12bdf3a401c7?tab=contract)

Its source is verified on the explorer as an exact match. You can also compare the live code with this repository yourself:

```
npm ci
npm run build
npm run check-live
```

Built with solc 0.8.39, optimizer on with 200 runs, EVM version cancun.

## Our own test on mainnet

We ran these with our own money and small amounts. They are not customer activity.

| What happened | Block | Transaction |
|---|---|---|
| We deployed the factory | 147900833 | [0x9fa5…da9a](https://robinhoodchain.blockscout.com/tx/0x9fa593687c708e7134e353393c1d8388be3e432d6836d11391c2cb7fd6c6da9a) |
| We deposited $0.20 into our test vault | 147904579 | [0x4355…a0d2](https://robinhoodchain.blockscout.com/tx/0x4355aebae8d6c019900830079f38e7ea91ab1ea2588a88d4ac886294c305a0d2) |
| We added a test agent at $0.10 a day, with a ceiling of $0.20 | 147905815 | [0xbf7f…0133](https://robinhoodchain.blockscout.com/tx/0xbf7f9fd75ab684302f29602f1fc9030ec96500e5da5ee2fff7ae3a40870d0133) |
| The agent paid $0.05 to an approved address, which was our own wallet | 147906296 | [0x0385…48eb](https://robinhoodchain.blockscout.com/tx/0x0385cc61d5fc3be90e3e29f76e5cac1b5b69a17c652b7176fcd71fb0f61a48eb) |
| We withdrew $0.05 with the wallet alone | 147906938 | [0x049b…6b1c](https://robinhoodchain.blockscout.com/tx/0x049bde3bb55368fccdfdb88d162da0a523f2afa9edda24c9118277acdf986b1c) |
| We turned on the post-quantum second key | 147908282 | [0xc42e…b3ac](https://robinhoodchain.blockscout.com/tx/0xc42edeb4332120d1f7aec4437c34a11bb2848df71c742a118f4bb392e87fb3ac) |
| We withdrew $0.02 with both keys | 147908556 | [0xa1a1…71a3](https://robinhoodchain.blockscout.com/tx/0xa1a120e411fc5beab57eaa4c47386b68d0f69a0b8efad4441dc9cd6bfdc671a3) |
| We saved the same $0.20 ceiling again, and the contract recorded the agent’s limit going from $0.10 to $0.20 | 148399925 | [0x55a8…4ff0](https://robinhoodchain.blockscout.com/tx/0x55a8627461e9484cd13e9a3e6682fca69f31ece3ffbf4423cee6b9fb1d4f4ff0) |

We set this agent to need one clean day. The contract writes an increase down the next time the agent asks to pay or the owner saves its ceiling. Here it was the owner saving the same ceiling.

A blocked request, a strike pause and the 30-day removal of a lost second key have been tested on a local chain only, not on mainnet.

## Run the tests

Needs Node 22 or newer. The tests start a throwaway local chain and need no wallet.

```
npm ci
npm test
```

They cover the limit rules, permissions, withdrawals and the second key, including the published RFC 8554 example and 120 random steps compared with `lib/rules.mjs`.

## Connect an agent

[`examples/agent.mjs`](examples/agent.mjs) asks the vault whether a payment would pass, then sends it. **It uses mainnet by default, so it spends real money.**

1. Give the agent its own new wallet with a little ETH for gas. Never use the owner's wallet.
2. In the app, add that wallet as an agent and approve a recipient.
3. Put `VAULT`, `TO`, `AMOUNT` and `AGENT_PRIVATE_KEY` in a `.env` file. Git ignores that file. Never commit it.

```
node --env-file=.env examples/agent.mjs
```

A blocked `pay` does not revert. It returns `false` and writes a `Blocked` event, so look for the `Paid` event before you count a payment as done.

## Known limits

- Works with standard ERC-20 tokens only. Fee-on-transfer and rebasing tokens are not supported.
- The contracts cannot be upgraded, so a fix would mean a new factory and new vaults.
- An agent with a stolen key can still spend up to its limit at addresses you approved.

## License

[MIT](LICENSE)
