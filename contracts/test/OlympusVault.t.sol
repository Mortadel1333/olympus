// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {OlympusVault} from "../src/OlympusVault.sol";
import {KeeperFeedReader} from "../src/adapters/KeeperFeedReader.sol";

contract USDC is ERC20 {
    constructor() ERC20("USD Coin", "USDC") {}
    function decimals() public pure override returns (uint8) { return 6; }
    function mint(address to, uint256 a) external { _mint(to, a); }
}

contract OlympusVaultTest is Test {
    USDC usdc;
    KeeperFeedReader feed;
    OlympusVault vault;
    address agent = makeAddr("agent");
    address keeper = makeAddr("keeper");
    address core = makeAddr("coreAccount");
    address bridge = makeAddr("bridge");
    address alice = makeAddr("alice");
    uint32 constant BTC = 0;
    uint32 constant ETH = 1;

    function setUp() public {
        vm.warp(1_800_000_000);
        usdc = new USDC();
        feed = new KeeperFeedReader(keeper);
        OlympusVault.Guardrails memory r = OlympusVault.Guardrails({
            maxOrderBps: 2_000, maxGrossBps: 20_000, maxSlippageBps: 50, maxDrawdownBps: 1_500,
            maxQuoteAge: 5, maxAccountAge: 60, maxOrdersPerWindow: 3, window: 1
        });
        vault = new OlympusVault(usdc, "Olympus Vault", "oUSDC", feed, agent, keeper, core, bridge, r);
        vault.setAllowedAsset(BTC, true);
        usdc.mint(alice, 10_000e6);
        vm.startPrank(alice); usdc.approve(address(vault), type(uint256).max); vault.deposit(10_000e6, alice); vm.stopPrank();
    }

    function _quote(uint32 a, uint64 bid, uint64 ask) internal {
        uint32[] memory as_ = new uint32[](1); uint64[] memory b = new uint64[](1); uint64[] memory k = new uint64[](1);
        as_[0] = a; b[0] = bid; k[0] = ask;
        vm.prank(keeper); feed.postQuotes(as_, b, k, uint64(block.timestamp));
    }

    function _equity(int256 usd, uint256 gross) internal {
        vm.prank(keeper); feed.postAccount(core, usd, gross, uint64(block.timestamp));
    }

    // Move all capital to HyperCore and make it show in equity.
    function _deploy() internal {
        vm.prank(keeper); vault.sendToCore(10_000e6);
        _equity(10_000e6, 0);
        vm.prank(keeper); vault.settleTransit(10_000e6);
    }

    function test_DepositMintsShares() public view {
        assertEq(vault.totalAssets(), 10_000e6);
        assertEq(vault.balanceOf(alice), 10_000e6 * 1e6);
    }

    function test_NavCountsTransitAndCoreEquity() public {
        vm.prank(keeper); vault.sendToCore(4_000e6);
        assertEq(vault.totalAssets(), 10_000e6);
        _equity(4_200e6, 0);
        vm.prank(keeper); vault.settleTransit(4_000e6);
        assertEq(vault.totalAssets(), 10_200e6);
    }

    function test_AgentOrderEmitsIntent() public {
        _deploy(); _quote(BTC, 99_990e8, 100_010e8);
        vm.prank(agent);
        uint256 id = vault.submitOrder(BTC, true, 100_000e8, 0.01e8, false, OlympusVault.Tif.Ioc); // $1,000
        assertEq(id, 1);
    }

    function test_OnlyAgentCanTrade() public {
        _deploy(); _quote(BTC, 99_990e8, 100_010e8);
        vm.expectRevert(OlympusVault.NotAgent.selector);
        vault.submitOrder(BTC, true, 100_000e8, 0.01e8, false, OlympusVault.Tif.Ioc);
    }

    function test_RejectsUnlistedMarket() public {
        _deploy(); _quote(ETH, 3_000e8, 3_001e8);
        vm.prank(agent); vm.expectRevert(OlympusVault.AssetNotAllowed.selector);
        vault.submitOrder(ETH, true, 3_000e8, 1e8, false, OlympusVault.Tif.Ioc);
    }

    function test_RejectsStaleQuote() public {
        _deploy(); _quote(BTC, 99_990e8, 100_010e8);
        vm.warp(block.timestamp + 6); _equity(10_000e6, 0);
        vm.prank(agent); vm.expectRevert(OlympusVault.StaleQuote.selector);
        vault.submitOrder(BTC, true, 100_000e8, 0.01e8, false, OlympusVault.Tif.Ioc);
    }

    function test_RejectsPriceOutsideBand() public {
        _deploy(); _quote(BTC, 99_990e8, 100_010e8);
        vm.prank(agent); vm.expectRevert(OlympusVault.PriceOutOfBand.selector);
        vault.submitOrder(BTC, true, 101_000e8, 0.01e8, false, OlympusVault.Tif.Ioc); // 1% away, band is 0.5%
    }

    function test_RejectsOversizedOrder() public {
        _deploy(); _quote(BTC, 99_990e8, 100_010e8);
        vm.prank(agent); vm.expectRevert(OlympusVault.OrderTooLarge.selector);
        vault.submitOrder(BTC, true, 100_000e8, 0.03e8, false, OlympusVault.Tif.Ioc); // $3,000 > 20% of $10,000
    }

    function test_RejectsExposureAboveCap() public {
        _deploy(); _quote(BTC, 99_990e8, 100_010e8);
        _equity(10_000e6, 19_500e6); // already 1.95x
        vm.prank(agent); vm.expectRevert(OlympusVault.ExposureTooHigh.selector);
        vault.submitOrder(BTC, true, 100_000e8, 0.01e8, false, OlympusVault.Tif.Ioc);
    }

    function test_RateLimit() public {
        _deploy(); _quote(BTC, 99_990e8, 100_010e8);
        vm.startPrank(agent);
        for (uint256 i; i < 3; ++i) vault.submitOrder(BTC, true, 100_000e8, 0.001e8, false, OlympusVault.Tif.Ioc);
        vm.expectRevert(OlympusVault.RateLimited.selector);
        vault.submitOrder(BTC, true, 100_000e8, 0.001e8, false, OlympusVault.Tif.Ioc);
        vm.stopPrank();
        vm.warp(block.timestamp + 1); _quote(BTC, 99_990e8, 100_010e8); _equity(10_000e6, 0);
        vm.prank(agent); vault.submitOrder(BTC, true, 100_000e8, 0.001e8, false, OlympusVault.Tif.Ioc);
    }

    function test_DrawdownHaltsNewRiskButAllowsReduceOnly() public {
        _deploy(); _quote(BTC, 99_990e8, 100_010e8);
        _equity(8_000e6, 5_000e6); // -20% > 15% limit
        vm.prank(agent); vm.expectRevert(OlympusVault.IsHalted.selector);
        vault.submitOrder(BTC, true, 100_000e8, 0.001e8, false, OlympusVault.Tif.Ioc);
        vault.checkpoint();
        assertTrue(vault.halted());
        vm.prank(agent);
        vault.submitOrder(BTC, false, 100_000e8, 0.01e8, true, OlympusVault.Tif.Ioc);
        vault.resume();
        assertFalse(vault.halted());
    }

    function test_ResultIsIdempotent() public {
        _deploy(); _quote(BTC, 99_990e8, 100_010e8);
        vm.prank(agent); uint256 id = vault.submitOrder(BTC, true, 100_000e8, 0.01e8, false, OlympusVault.Tif.Ioc);
        vm.startPrank(keeper);
        vault.reportResult(id, OlympusVault.Status.Filled, 0.01e8, 100_005e8);
        vm.expectRevert(OlympusVault.AlreadyFinal.selector);
        vault.reportResult(id, OlympusVault.Status.Filled, 0.01e8, 100_005e8);
        vm.stopPrank();
    }

    function test_WithdrawLimitedToIdle() public {
        vm.prank(keeper); vault.sendToCore(9_000e6);
        _equity(9_000e6, 0);
        vm.prank(keeper); vault.settleTransit(9_000e6);
        assertEq(vault.maxWithdraw(alice), 1_000e6);
        vm.prank(alice); vault.withdraw(1_000e6, alice, alice);
        assertEq(usdc.balanceOf(alice), 1_000e6);
    }

    function test_StaleEquityBlocksDepositsOnceDeployed() public {
        _deploy();
        vm.warp(block.timestamp + 61);
        usdc.mint(alice, 1e6);
        vm.prank(alice); vm.expectRevert(OlympusVault.StaleAccount.selector);
        vault.deposit(1e6, alice);
    }

    function test_PausedBlocksDepositsAndOrders() public {
        _deploy(); _quote(BTC, 99_990e8, 100_010e8);
        vault.setPaused(true);
        vm.prank(agent); vm.expectRevert(OlympusVault.IsPaused.selector);
        vault.submitOrder(BTC, true, 100_000e8, 0.001e8, false, OlympusVault.Tif.Ioc);
        assertEq(vault.maxDeposit(alice), 0);
    }

    function test_FeedNeverGoesBackInTime() public {
        _quote(BTC, 99_990e8, 100_010e8);
        uint32[] memory as_ = new uint32[](1); uint64[] memory b = new uint64[](1); uint64[] memory k = new uint64[](1);
        as_[0] = BTC; b[0] = 1e8; k[0] = 2e8;
        vm.prank(keeper); feed.postQuotes(as_, b, k, uint64(block.timestamp - 10));
        (uint64 bid,,) = feed.bbo(BTC);
        assertEq(bid, 99_990e8);
    }

    function testFuzz_InflationAttackIsNotProfitable(uint64 donation) public {
        // A fresh vault, a 1-wei first deposit, then a donation: the next depositor must still get shares.
        OlympusVault.Guardrails memory r = OlympusVault.Guardrails(2_000, 20_000, 50, 1_500, 5, 60, 3, 1);
        OlympusVault v = new OlympusVault(usdc, "V", "V", feed, agent, keeper, makeAddr("c2"), bridge, r);
        address eve = makeAddr("eve"); address bob = makeAddr("bob");
        usdc.mint(eve, 1 + uint256(donation)); usdc.mint(bob, 1_000e6);
        vm.startPrank(eve); usdc.approve(address(v), type(uint256).max); v.deposit(1, eve); usdc.transfer(address(v), donation); vm.stopPrank();
        vm.startPrank(bob); usdc.approve(address(v), type(uint256).max);
        if (v.previewDeposit(1_000e6) == 0) { vm.expectRevert(OlympusVault.ZeroShares.selector); v.deposit(1_000e6, bob); }
        else { v.deposit(1_000e6, bob); assertGt(v.balanceOf(bob), 0); }
        vm.stopPrank();
        // The attacker never gets back more than they put in.
        assertLe(v.previewRedeem(v.balanceOf(eve)), 1 + uint256(donation));
    }

    function test_depositCap() public {
        vault.setDepositCap(15_000e6);
        assertEq(vault.maxDeposit(alice), 5_000e6);
        usdc.mint(alice, 20_000e6);
        vm.startPrank(alice);
        usdc.approve(address(vault), type(uint256).max);
        vault.deposit(5_000e6, alice);
        vm.expectRevert();
        vault.deposit(1, alice);
        vm.stopPrank();
        assertEq(vault.maxDeposit(alice), 0);
        vm.prank(alice); vm.expectRevert(); vault.setDepositCap(1);
    }
}
