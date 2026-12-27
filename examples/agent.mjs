// Minimal agent: ask the vault first, then pay.
// VAULT=0x.. TO=0x.. AMOUNT=1.50 AGENT_PRIVATE_KEY=0x.. node examples/agent.mjs
// Uses Robinhood Chain mainnet, so it spends real money. Set RPC_URL to use another network.
import { createPublicClient, createWalletClient, defineChain, http, parseAbi, parseUnits, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const { VAULT, TO, AMOUNT, AGENT_PRIVATE_KEY, RPC_URL = "https://rpc.mainnet.chain.robinhood.com" } = process.env;
const abi = parseAbi([
  "function asset() view returns (address)",
  "function decimals() view returns (uint8)",
  "function preview(address agent, address to, uint256 amount) view returns (uint8)",
  "function pay(address to, uint256 amount, bytes32 ref) returns (bool)",
]);
const pub = createPublicClient({ transport: http(RPC_URL) });
const chain = defineChain({ id: await pub.getChainId(), name: "chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } });
const account = privateKeyToAccount(AGENT_PRIVATE_KEY);
const wallet = createWalletClient({ account, chain, transport: http(RPC_URL) });

const asset = await pub.readContract({ address: VAULT, abi, functionName: "asset" });
const amount = parseUnits(AMOUNT, await pub.readContract({ address: asset, abi, functionName: "decimals" }));

const verdict = await pub.readContract({ address: VAULT, abi, functionName: "preview", args: [account.address, TO, amount] });
if (verdict !== 0) {
  console.log("Not sent:", verdict === 1 ? "recipient is not approved" : "over today's limit");
  process.exit(2);
}
const { request } = await pub.simulateContract({ account, address: VAULT, abi, functionName: "pay", args: [TO, amount, zeroHash] });
const receipt = await pub.waitForTransactionReceipt({ hash: await wallet.writeContract(request) });
console.log(receipt.status === "success" ? "Mined" : "Failed", receipt.transactionHash);
