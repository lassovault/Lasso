// Shared helpers: starts a throwaway local chain and deploys the contracts on it.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicClient, createTestClient, createWalletClient, defineChain, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

export const root = fileURLToPath(new URL("..", import.meta.url));
export const C = JSON.parse(readFileSync(new URL("../lib/contracts.json", import.meta.url), "utf8"));
export const usd = (n) => BigInt(Math.round(n * 1e6));
export const DAY = 86400;

export async function startChain(port) {
  const url = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ["node_modules/hardhat/dist/src/cli.js", "node", "--port", String(port)], { cwd: root, stdio: "ignore" });
  const chain = defineChain({ id: 31337, name: "Local test chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [url] } } });
  const transport = http(url);
  const pub = createPublicClient({ chain, transport, pollingInterval: 30, cacheTime: 0 });
  const test = createTestClient({ chain, transport, mode: "hardhat" });
  for (let i = 0; ; i++) {
    try { await pub.getChainId(); break; } catch (e) {
      if (i > 150) { proc.kill(); throw e; }
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  const user = async () => {
    const key = generatePrivateKey(); // fresh key for this run only
    const account = privateKeyToAccount(key);
    await test.setBalance({ address: account.address, value: 10n ** 20n });
    return Object.assign(createWalletClient({ account, chain, transport }), { key });
  };
  const deploy = async (wallet, name, args = []) => {
    const hash = await wallet.deployContract({ abi: C[name].abi, bytecode: C[name].bytecode, args });
    return (await pub.waitForTransactionReceipt({ hash })).contractAddress;
  };
  const send = async (wallet, name, address, functionName, args = []) => {
    // simulate first: it surfaces the custom error by name
    const { request, result } = await pub.simulateContract({ account: wallet.account, abi: C[name].abi, address, functionName, args });
    const receipt = await pub.waitForTransactionReceipt({ hash: await wallet.writeContract(request) });
    if (receipt.status !== "success") throw new Error("reverted");
    return result;
  };
  const read = (name, address, functionName, args = []) => pub.readContract({ abi: C[name].abi, address, functionName, args });
  /** Jump to noon UTC, n days ahead, so a test never straddles midnight. */
  const nextDay = async (n = 1) => {
    const { timestamp } = await pub.getBlock();
    const t = (timestamp / BigInt(DAY) + BigInt(n)) * BigInt(DAY) + 43200n;
    await test.setNextBlockTimestamp({ timestamp: t });
    await test.mine({ blocks: 1 });
  };
  return { url, chain, pub, test, user, deploy, send, read, nextDay, stop: () => proc.kill() };
}
