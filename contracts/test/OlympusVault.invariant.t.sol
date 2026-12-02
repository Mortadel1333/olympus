// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";
import {OlympusVault} from "../src/OlympusVault.sol";
import {KeeperFeedReader} from "../src/adapters/KeeperFeedReader.sol";
import {USDC} from "./OlympusVault.t.sol";

/// Drives the vault with random agent orders, keeper updates, deposits and withdrawals, and records
/// every order the vault accepted together with the market state it was accepted against.
contract Handler is Test {
    OlympusVault public vault;
    KeeperFeedReader public feed;
    USDC public usdc;
    address public agent;
    address public keeper;
    address public core;
    address public owner;
    address[3] internal users;

    // ghost state
    uint256 public accepted;
    mapping(bytes4 => uint256) public reasons;
    uint256 public oversized;        // accepted non-reduce orders above maxOrderBps of NAV
    uint256 public overexposed;      // accepted non-reduce orders that push gross above maxGrossBps
    uint256 public outOfBand;        // accepted orders priced outside the band around the mid
    uint256 public staleAccepted;    // accepted orders on a quote older than maxQuoteAge
    uint256 public riskWhileHalted;  // accepted non-reduce orders while the breaker was on
    uint256 public disallowedAsset;  // accepted orders on a market the owner did not allow
    int256 public equity;            // last equity posted for the core account
    uint256 public gross;            // last gross notional posted

    constructor(OlympusVault v, KeeperFeedReader f, USDC u, address a, address k, address c, address o) {
        vault = v; feed = f; usdc = u; agent = a; keeper = k; core = c; owner = o;
        users = [makeAddr("u1"), makeAddr("u2"), makeAddr("u3")];
        for (uint256 i; i < 3; i++) {
            usdc.mint(users[i], 1_000_000e6);
            vm.prank(users[i]); usdc.approve(address(v), type(uint256).max);
        }
    }

    // ------------------------------------------------------------ keeper side

    function postQuote(uint256 asset, uint256 mid, uint256 spreadBps) external {
        uint32 a = uint32(bound(asset, 0, 2));
        mid = bound(mid, 1_000e8, 200_000e8);
        spreadBps = bound(spreadBps, 1, 30);
        uint256 half = mid * spreadBps / 20_000;
        uint32[] memory as_ = new uint32[](1); uint64[] memory b = new uint64[](1); uint64[] memory k = new uint64[](1);
        as_[0] = a; b[0] = uint64(mid - half); k[0] = uint64(mid + half);
        vm.prank(keeper); feed.postQuotes(as_, b, k, uint64(block.timestamp));
    }

    /// Equity drifts by up to ±3% of the core balance per update (sometimes a crash), gross up to 1.6x NAV.
    function postAccount(uint256 moveBps, bool crash, uint256 g) external {
        uint256 base = equity > 0 ? uint256(equity) : 0;
        if (base == 0) base = vault.inTransit();
        int256 move = int256(bound(moveBps, 0, 600)) - 300;
        if (crash) move = -2_500;
        int256 eq = int256(base) + int256(base) * move / 10_000;
        g = bound(g, 0, vault.totalAssets() * 16 / 10);
        vm.prank(keeper); feed.postAccount(core, eq, g, uint64(block.timestamp));
        equity = eq; gross = g;
    }

    /// The owner reviews and lifts the breaker.
    function resume() external {
        if (!vault.halted()) return;
        vm.prank(owner); vault.resume();
    }

    function sendToCore(uint256 amount) external {
        amount = bound(amount, 0, vault.idle());
        if (amount == 0) return;
        vm.prank(keeper); vault.sendToCore(amount);
    }

    function settle(uint256 amount) external {
        amount = bound(amount, 0, vault.inTransit());
        vm.prank(keeper); vault.settleTransit(amount);
    }

    function warp(uint256 secs) external { vm.warp(block.timestamp + bound(secs, 0, 8)); }

    function checkpoint() external { vault.checkpoint(); }

    // ------------------------------------------------------------ users

    function deposit(uint256 who, uint256 amount) external {
        amount = bound(amount, 1e6, 100_000e6);
        vm.prank(users[who % 3]);
        try vault.deposit(amount, users[who % 3]) {} catch {}
    }

    function withdraw(uint256 who, uint256 amount) external {
        address u = users[who % 3];
        uint256 max = vault.maxWithdraw(u);
        if (max == 0) return;
        vm.prank(u);
        try vault.withdraw(bound(amount, 1, max), u, u) {} catch {}
    }

    // ------------------------------------------------------------ agent

    struct Snap { uint32 a; uint256 px; uint256 sz; bool reduceOnly; uint256 mid; uint256 mid2; uint256 band; uint64 qAt; uint32 maxQuoteAge; uint256 nav; uint16 maxOrderBps; uint16 maxGrossBps; bool halted; bool allowed; uint256 gross; }

    function submit(uint256 asset, bool isBuy, uint256 px, uint256 sz, bool reduceOnly) external {
        Snap memory s;
        uint256 pick = bound(asset, 0, 5);
        s.a = pick == 5 ? 2 : uint32(pick % 2); // the forbidden market 2 one time in six
        s.reduceOnly = reduceOnly;
        _snapshot(s);
        if (s.mid == 0) return;
        // Aim near the limits so the fuzzer hits both sides of every rule:
        // price within ±0.45% of the mid (band is 0.30%), notional up to 20% of NAV (limit is 10%).
        int256 offBps = int256(bound(px, 0, 90)) - 45;
        s.px = uint256(int256(s.mid) + int256(s.mid) * offBps / 10_000);
        uint256 notional = s.nav * bound(sz, 1, 2_000) / 10_000;
        s.sz = notional * 1e10 / s.px;
        if (s.sz == 0 || s.sz > type(uint64).max) return;
        vm.prank(agent);
        try vault.submitOrder(s.a, isBuy, uint64(s.px), uint64(s.sz), reduceOnly, OlympusVault.Tif.Ioc) {
            _record(s);
        } catch (bytes memory err) { reasons[bytes4(err)]++; }
    }

    /// What the vault will check the order against.
    function _snapshot(Snap memory s) internal view {
        (uint64 bid, uint64 ask, uint64 qAt) = feed.bbo(s.a);
        (uint16 maxOrderBps, uint16 maxGrossBps, uint16 maxSlip,, uint32 maxQuoteAge,,,) = vault.rails();
        s.mid = (uint256(bid) + uint256(ask)) / 2;
        s.mid2 = uint256(bid) + uint256(ask);
        s.band = (uint256(bid) + uint256(ask)) * maxSlip / 10_000; // in 2x-price units, like the vault
        s.qAt = qAt;
        s.maxQuoteAge = maxQuoteAge;
        s.nav = vault.totalAssets();
        s.maxOrderBps = maxOrderBps;
        s.maxGrossBps = maxGrossBps;
        s.halted = vault.halted() || vault.inDrawdown();
        s.allowed = vault.allowedAsset(s.a);
        s.gross = gross;
    }

    function _record(Snap memory s) internal {
        accepted++;
        if (!s.allowed) disallowedAsset++;
        if (s.qAt == 0 || block.timestamp > s.qAt + s.maxQuoteAge) staleAccepted++;
        if (s.px * 2 > s.mid2 + s.band || s.px * 2 + s.band < s.mid2) outOfBand++;
        if (!s.reduceOnly) {
            uint256 notional = s.sz * s.px / 1e10;
            if (notional > s.nav * s.maxOrderBps / 10_000) oversized++;
            if (s.gross + notional > s.nav * s.maxGrossBps / 10_000) overexposed++;
            if (s.halted) riskWhileHalted++;
        }
    }
}

contract OlympusVaultInvariantTest is Test {
    USDC usdc;
    KeeperFeedReader feed;
    OlympusVault vault;
    Handler handler;
    address agent = makeAddr("agent");
    address keeper = makeAddr("keeper");
    address core = makeAddr("coreAccount");
    address bridge = makeAddr("bridge");

    function setUp() public {
        vm.warp(1_800_000_000);
        usdc = new USDC();
        feed = new KeeperFeedReader(keeper);
        OlympusVault.Guardrails memory r = OlympusVault.Guardrails({
            maxOrderBps: 1_000, maxGrossBps: 15_000, maxSlippageBps: 30, maxDrawdownBps: 1_000,
            maxQuoteAge: 10, maxAccountAge: 120, maxOrdersPerWindow: 10, window: 60
        });
        vault = new OlympusVault(usdc, "Olympus Vault", "oUSDC", feed, agent, keeper, core, bridge, r);
        vault.setAllowedAsset(0, true);
        vault.setAllowedAsset(1, true); // market 2 stays forbidden
        handler = new Handler(vault, feed, usdc, agent, keeper, core, address(this));
        targetContract(address(handler));
    }

    function afterInvariant() public view {
        console.log('accepted', handler.accepted(), 'refused: band', handler.reasons(OlympusVault.PriceOutOfBand.selector));
        console.log('size', handler.reasons(OlympusVault.OrderTooLarge.selector), 'exposure', handler.reasons(OlympusVault.ExposureTooHigh.selector));
        console.log('stale', handler.reasons(OlympusVault.StaleQuote.selector), 'halted', handler.reasons(OlympusVault.IsHalted.selector));
    }

    /// Every order the vault accepted respected the size limit at the moment it was accepted.
    function invariant_NoOversizedOrder() public view { assertEq(handler.oversized(), 0); }

    /// ...and the gross exposure limit.
    function invariant_NoExposureBreach() public view { assertEq(handler.overexposed(), 0); }

    /// ...and the price band around the HyperCore mid.
    function invariant_NoOrderOutsideBand() public view { assertEq(handler.outOfBand(), 0); }

    /// ...and was checked against a fresh quote.
    function invariant_NoStaleQuoteAccepted() public view { assertEq(handler.staleAccepted(), 0); }

    /// ...and only on markets the owner allowed.
    function invariant_OnlyAllowedMarkets() public view { assertEq(handler.disallowedAsset(), 0); }

    /// While the drawdown breaker is on, the agent can only reduce risk.
    function invariant_NoNewRiskWhileHalted() public view { assertEq(handler.riskWhileHalted(), 0); }

    /// The agent never ends up with funds or shares.
    function invariant_AgentHoldsNothing() public view {
        assertEq(usdc.balanceOf(agent), 0);
        assertEq(vault.balanceOf(agent), 0);
    }

    /// Every accepted order has exactly one nonce.
    function invariant_NonceCountsAcceptedOrders() public view { assertEq(vault.nonce(), handler.accepted()); }

    /// NAV is exactly idle USDC + capital in transit + non-negative HyperCore equity.
    function invariant_NavAccounting() public view {
        int256 e = handler.equity();
        uint256 core_ = e > 0 ? uint256(e) : 0;
        assertEq(vault.totalAssets(), usdc.balanceOf(address(vault)) + vault.inTransit() + core_);
    }
}
