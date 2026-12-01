// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {OlympusVault} from "../src/OlympusVault.sol";
import {KeeperFeedReader} from "../src/adapters/KeeperFeedReader.sol";

/// forge script script/Deploy.s.sol --rpc-url elysium_testnet --broadcast
/// Env: PRIVATE_KEY (deployer, testnet only), USDC, AGENT, KEEPER, CORE_ACCOUNT, CORE_DEPOSIT, SEED (optional, USDC units)
contract Deploy is Script {
    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address usdc = vm.envOr("USDC", address(0x7D29d8047B905000459c0E80c34a26CeedcB47b2)); // Elysium testnet USDC
        address agent = vm.envAddress("AGENT");
        address keeper = vm.envAddress("KEEPER");
        address coreAccount = vm.envAddress("CORE_ACCOUNT");
        address coreDeposit = vm.envAddress("CORE_DEPOSIT");
        uint256 seed = vm.envOr("SEED", uint256(0));

        OlympusVault.Guardrails memory rails = OlympusVault.Guardrails({
            maxOrderBps: 1_000,        // one order <= 10% of NAV
            maxGrossBps: 15_000,       // gross exposure <= 1.5x NAV
            maxSlippageBps: 30,        // limit price within 0.30% of HyperCore mid
            maxDrawdownBps: 1_000,     // -10% from the high-water mark halts new risk
            maxQuoteAge: 10,           // keeper feed; tighten to ~1s with the precompile
            maxAccountAge: 120,
            maxOrdersPerWindow: 10,
            window: 60
        });

        vm.startBroadcast(pk);
        KeeperFeedReader feed = new KeeperFeedReader(keeper);
        OlympusVault vault = new OlympusVault(IERC20(usdc), "Olympus BTC-ETH Vault", "olyUSDC", feed, agent, keeper, coreAccount, coreDeposit, rails);
        vault.setAllowedAsset(0, true); // BTC perp
        vault.setAllowedAsset(1, true); // ETH perp
        if (seed > 0) {
            // Dead shares: the first deposit goes to an address nobody controls, so share price can't be gamed.
            IERC20(usdc).approve(address(vault), seed);
            vault.deposit(seed, address(0xdEaD));
        }
        vm.stopBroadcast();

        console2.log("KeeperFeedReader", address(feed));
        console2.log("OlympusVault", address(vault));
    }
}
