// Reads straight from Arbitrum: the subaccount's approval in GMX's DataStore (the contract every subaccount order is
// checked against), and the wallet's stablecoin balances and allowances. The GMX API serves the same numbers; reading
// the chain means a key is only trusted on what the contracts themselves will enforce.

import { createPublicClient, erc20Abi, http, parseAbi, type Address, type PublicClient } from 'viem';
import { arbitrum, arbitrumSepolia } from 'viem/chains';
import { getContract, maxAllowedSubaccountActionCountKey, SUBACCOUNT_ORDER_ACTION, subaccountActionCountKey, subaccountExpiresAtKey, subaccountListKey } from './sdk';

const DATA_STORE_ABI = parseAbi([
  'function containsAddress(bytes32 setKey, address value) view returns (bool)',
  'function getUint(bytes32 key) view returns (uint256)',
]);

/** A subaccount's order permission as DataStore holds it. Removing the subaccount takes it off the list. */
export interface SubaccountState {
  listed: boolean;
  expiresAt: number; // unix seconds
  maxAllowed: bigint;
  used: bigint;
}

export interface WalletState {
  balances: Map<string, bigint>; // lower-cased token -> raw balance
  allowances: Map<string, bigint>; // lower-cased token -> raw allowance to GMX's router
}

/** What the venue needs from the chain; tests replace it. */
export interface ChainReader {
  subaccount(account: string, subaccount: string): Promise<SubaccountState>;
  wallet(account: string, tokens: string[]): Promise<WalletState>;
}

export function viemChain(chainId: number, rpcUrl: string): ChainReader {
  const chain = chainId === arbitrum.id ? arbitrum : arbitrumSepolia;
  // Batched into one multicall per tick of the event loop, so a poll costs one RPC request.
  const client: PublicClient = createPublicClient({ chain, transport: http(rpcUrl, { timeout: 15_000, retryCount: 2 }), batch: { multicall: true } });
  const dataStore = getContract(chainId as never, 'DataStore') as Address;
  // Express orders pull collateral and the relay fee through GMX's Router: this is the allowance they spend.
  const router = getContract(chainId as never, 'SyntheticsRouter') as Address;
  const uint = (key: string) => client.readContract({ address: dataStore, abi: DATA_STORE_ABI, functionName: 'getUint', args: [key as `0x${string}`] });

  return {
    async subaccount(account, subaccount) {
      const [listed, expiresAt, maxAllowed, used] = await Promise.all([
        client.readContract({ address: dataStore, abi: DATA_STORE_ABI, functionName: 'containsAddress', args: [subaccountListKey(account) as `0x${string}`, subaccount as Address] }),
        uint(subaccountExpiresAtKey(account, subaccount, SUBACCOUNT_ORDER_ACTION)),
        uint(maxAllowedSubaccountActionCountKey(account, subaccount, SUBACCOUNT_ORDER_ACTION)),
        uint(subaccountActionCountKey(account, subaccount, SUBACCOUNT_ORDER_ACTION)),
      ]);
      return { listed, expiresAt: Number(expiresAt), maxAllowed, used };
    },
    async wallet(account, tokens) {
      const reads = await Promise.all(tokens.map((t) => Promise.all([
        client.readContract({ address: t as Address, abi: erc20Abi, functionName: 'balanceOf', args: [account as Address] }),
        client.readContract({ address: t as Address, abi: erc20Abi, functionName: 'allowance', args: [account as Address, router] }),
      ])));
      return {
        balances: new Map(tokens.map((t, i) => [t.toLowerCase(), reads[i][0]])),
        allowances: new Map(tokens.map((t, i) => [t.toLowerCase(), reads[i][1]])),
      };
    },
  };
}
