// Step 1: creates the agent and keeper wallets for Elysium, saved in bot/.env on THIS computer only.
// They only need a little HYPE for gas. They never hold depositor funds.
import { saveEnv } from './env.mjs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
const out = {};
for (const k of ['AGENT_KEY', 'KEEPER_KEY']) {
  if (!process.env[k]) out[k] = generatePrivateKey();
}
saveEnv({ CHAIN_ID: 99901, ELYSIUM_RPC: 'https://rpc.elysium.kinetiq.xyz', HL_MAINNET: 1, ...out });
const a = privateKeyToAccount(process.env.AGENT_KEY).address, k = privateKeyToAccount(process.env.KEEPER_KEY).address;
console.log('\nWallets ready (keys saved in bot/.env on this computer, never share that file):');
console.log('  Agent  ', a);
console.log('  Keeper ', k);
console.log('\nSend about 0.05 HYPE on Elysium to each of these two addresses for gas.');
console.log('Next:');
console.log('  1. On app.hyperliquid.xyz (your trading account) > More > API: create an API wallet, paste its key in bot/.env as HL_AGENT_KEY=...');
console.log('  2. Create your vault in the Olympus app with the two addresses above, and paste the block it gives you in bot/.env');
console.log('  3. Start the bot: 3-start-bot (Windows) or npm run bot');
