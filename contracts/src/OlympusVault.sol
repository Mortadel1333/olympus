// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IHyperCoreReader} from "./interfaces/IHyperCoreReader.sol";

/// @title Olympus vault
/// @notice An ERC-4626 vault on Elysium whose capital trades on HyperCore through an AI agent.
/// The agent never holds the money. It can only propose orders, and every order is checked here against
/// guardrails that read HyperCore data (allowed markets, size, exposure, price band, rate, drawdown).
/// Accepted orders are emitted as intents; a keeper signs them on HyperCore with an API agent key, which
/// HyperCore lets place and cancel orders but never withdraw. This follows Elysium's order-intent model
/// (ElysiumCoreWriter + registrar), so the keeper can be swapped for Kinetiq's once its interface ships.
contract OlympusVault is ERC4626, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using Math for uint256;

    enum Tif { Gtc, Ioc, Alo }
    enum Status { None, Pending, Filled, PartiallyFilled, Cancelled, Rejected }

    struct Guardrails {
        uint16 maxOrderBps;      // max notional of one order, in bps of NAV
        uint16 maxGrossBps;      // max gross exposure after the order, in bps of NAV (e.g. 20000 = 2x)
        uint16 maxSlippageBps;   // limit price must stay within this band around the HyperCore mid
        uint16 maxDrawdownBps;   // share price drop from its high-water mark that halts new risk
        uint32 maxQuoteAge;      // seconds: HyperCore quote freshness required to accept an order
        uint32 maxAccountAge;    // seconds: HyperCore equity freshness required to price shares
        uint16 maxOrdersPerWindow;
        uint32 window;           // seconds
    }

    struct Order {
        uint32 asset;
        bool isBuy;
        bool reduceOnly;
        Tif tif;
        uint64 limitPx;  // 1e8
        uint64 sz;       // 1e8 units of the asset
        Status status;
        uint64 filledSz;
        uint64 avgPx;
    }

    IHyperCoreReader public reader;
    address public agent;            // proposes orders
    address public keeper;           // signs intents on HyperCore, reports results, moves capital
    address public coreAccount;      // the HyperCore account this vault trades
    address public coreDeposit;      // where capital is sent to reach HyperCore (bridge entry)

    Guardrails public rails;
    mapping(uint32 => bool) public allowedAsset;

    uint256 public inTransit;        // USDC sent toward HyperCore, not yet visible in its equity
    uint256 public highWaterMark;    // share price (assets per 1e18 shares) high-water mark
    bool public halted;              // drawdown breaker: only reduce-only orders while true
    bool public paused;              // owner switch: no deposits, no orders

    uint256 public nonce;
    uint256 public depositCap = type(uint256).max;   // max total assets the vault accepts
    mapping(uint256 => Order) public orders;
    uint64 public windowStart;
    uint16 public ordersInWindow;

    event AgentSet(address agent);
    event KeeperSet(address keeper);
    event ReaderSet(address reader);
    event CoreSet(address coreAccount, address coreDeposit);
    event RailsSet(Guardrails rails);
    event AssetAllowed(uint32 indexed asset, bool allowed);
    event Paused(bool paused);
    event Halted(uint256 sharePrice, uint256 highWaterMark);
    event Resumed();
    event OrderIntent(uint256 indexed nonce, address indexed coreAccount, uint32 indexed asset, bool isBuy, uint64 limitPx, uint64 sz, bool reduceOnly, Tif tif);
    event CancelIntent(uint256 indexed nonce, address indexed coreAccount, uint32 indexed asset);
    event OrderResult(uint256 indexed nonce, Status status, uint64 filledSz, uint64 avgPx);
    event SentToCore(uint256 amount);
    event TransitSettled(uint256 amount);
    event DepositCapSet(uint256 cap);

    error NotAgent();
    error NotKeeper();
    error IsPaused();
    error IsHalted();
    error AssetNotAllowed();
    error ZeroSize();
    error StaleQuote();
    error StaleAccount();
    error PriceOutOfBand();
    error OrderTooLarge();
    error ExposureTooHigh();
    error RateLimited();
    error UnknownOrder();
    error AlreadyFinal();
    error BadRails();
    error NotEnoughIdle();
    error ZeroShares();

    modifier onlyAgent() { if (msg.sender != agent) revert NotAgent(); _; }
    modifier onlyKeeper() { if (msg.sender != keeper) revert NotKeeper(); _; }

    constructor(
        IERC20 usdc,
        string memory name_,
        string memory symbol_,
        IHyperCoreReader reader_,
        address agent_,
        address keeper_,
        address coreAccount_,
        address coreDeposit_,
        Guardrails memory rails_
    ) ERC20(name_, symbol_) ERC4626(usdc) Ownable(msg.sender) {
        reader = reader_;
        agent = agent_;
        keeper = keeper_;
        coreAccount = coreAccount_;
        coreDeposit = coreDeposit_;
        _setRails(rails_);
        highWaterMark = _sharePrice();
    }

    // ---------------------------------------------------------------- admin

    function setAgent(address a) external onlyOwner { agent = a; emit AgentSet(a); }
    function setKeeper(address k) external onlyOwner { keeper = k; emit KeeperSet(k); }
    function setReader(IHyperCoreReader r) external onlyOwner { reader = r; emit ReaderSet(address(r)); }
    function setCore(address account_, address deposit_) external onlyOwner { coreAccount = account_; coreDeposit = deposit_; emit CoreSet(account_, deposit_); }
    function setRails(Guardrails calldata r) external onlyOwner { _setRails(r); }
    function setAllowedAsset(uint32 asset, bool allowed) external onlyOwner { allowedAsset[asset] = allowed; emit AssetAllowed(asset, allowed); }
    function setPaused(bool p) external onlyOwner { paused = p; emit Paused(p); }
    function setDepositCap(uint256 cap) external onlyOwner { depositCap = cap; emit DepositCapSet(cap); }

    /// Lift the drawdown breaker and restart the high-water mark from today's share price.
    function resume() external onlyOwner {
        halted = false;
        highWaterMark = _sharePrice();
        emit Resumed();
    }

    function _setRails(Guardrails memory r) internal {
        if (r.maxOrderBps == 0 || r.maxOrderBps > 10_000 || r.maxGrossBps == 0 || r.maxSlippageBps > 2_000
            || r.maxDrawdownBps == 0 || r.maxDrawdownBps > 10_000 || r.maxQuoteAge == 0 || r.maxAccountAge == 0
            || r.maxOrdersPerWindow == 0 || r.window == 0) revert BadRails();
        rails = r;
        emit RailsSet(r);
    }

    // ---------------------------------------------------------------- accounting

    /// Idle USDC here + USDC on its way to HyperCore + the HyperCore account's equity (never below zero).
    function totalAssets() public view override returns (uint256) {
        // slither-disable-next-line unused-return
        (int256 equity,,) = reader.account(coreAccount);
        uint256 core = equity > 0 ? uint256(equity) : 0;
        return IERC20(asset()).balanceOf(address(this)) + inTransit + core;
    }

    function idle() public view returns (uint256) { return IERC20(asset()).balanceOf(address(this)); }

    /// Assets per 1e18 shares.
    function sharePrice() external view returns (uint256) { return _sharePrice(); }

    function _sharePrice() internal view returns (uint256) {
        return _convertToAssets(1e18, Math.Rounding.Floor);
    }

    function _decimalsOffset() internal pure override returns (uint8) { return 6; }

    function _requireFreshAccount() internal view {
        // slither-disable-next-line unused-return
        (,, uint64 at) = reader.account(coreAccount);
        // A vault that has never sent capital to HyperCore has nothing to price there.
        if (at == 0 && inTransit == 0) return;
        if (block.timestamp > at + rails.maxAccountAge) revert StaleAccount();
    }

    function inDrawdown() public view returns (bool) {
        return _sharePrice() < highWaterMark * (10_000 - rails.maxDrawdownBps) / 10_000;
    }

    /// Anyone can call: records a new high-water mark or trips the drawdown breaker.
    function checkpoint() public {
        uint256 p = _sharePrice();
        if (p > highWaterMark) { highWaterMark = p; return; }
        if (!halted && p < highWaterMark * (10_000 - rails.maxDrawdownBps) / 10_000) {
            halted = true;
            emit Halted(p, highWaterMark);
        }
    }

    // ---------------------------------------------------------------- deposits and withdrawals

    function maxDeposit(address) public view override returns (uint256) {
        if (paused) return 0;
        if (depositCap == type(uint256).max) return type(uint256).max;
        uint256 a = totalAssets();
        return a >= depositCap ? 0 : depositCap - a;
    }
    function maxMint(address r) public view override returns (uint256) {
        uint256 room = maxDeposit(r);
        // slither-disable-next-line incorrect-equality
        return room == type(uint256).max ? type(uint256).max : convertToShares(room);
    }

    /// Withdrawals are paid from idle USDC only; the keeper brings capital back from HyperCore when needed.
    function maxWithdraw(address owner_) public view override returns (uint256) {
        return Math.min(super.maxWithdraw(owner_), idle());
    }

    function maxRedeem(address owner_) public view override returns (uint256) {
        return Math.min(super.maxRedeem(owner_), _convertToShares(idle(), Math.Rounding.Floor));
    }

    function _deposit(address caller, address receiver, uint256 assets, uint256 shares) internal override nonReentrant {
        if (paused) revert IsPaused();
        // slither-disable-next-line incorrect-equality
        if (shares == 0) revert ZeroShares(); // never take a deposit for nothing (donation griefing)
        _requireFreshAccount();
        super._deposit(caller, receiver, assets, shares);
    }

    function _withdraw(address caller, address receiver, address owner_, uint256 assets, uint256 shares) internal override nonReentrant {
        _requireFreshAccount();
        super._withdraw(caller, receiver, owner_, assets, shares);
    }

    // ---------------------------------------------------------------- capital to and from HyperCore

    function sendToCore(uint256 amount) external onlyKeeper nonReentrant {
        if (paused) revert IsPaused();
        if (amount > idle()) revert NotEnoughIdle();
        inTransit += amount;
        IERC20(asset()).safeTransfer(coreDeposit, amount);
        emit SentToCore(amount);
    }

    /// Called once HyperCore equity includes capital that was in transit.
    function settleTransit(uint256 amount) external onlyKeeper {
        inTransit -= Math.min(amount, inTransit);
        emit TransitSettled(amount);
    }

    // ---------------------------------------------------------------- orders

    function submitOrder(uint32 asset_, bool isBuy, uint64 limitPx, uint64 sz, bool reduceOnly, Tif tif)
        external onlyAgent returns (uint256 id)
    {
        if (paused) revert IsPaused();
        if (!allowedAsset[asset_]) revert AssetNotAllowed();
        if (sz == 0 || limitPx == 0) revert ZeroSize();
        // A reverted call can't record the breaker, so the check is also done read-only here;
        // the keeper calls checkpoint() every cycle to persist it.
        checkpoint();
        if ((halted || inDrawdown()) && !reduceOnly) revert IsHalted();
        _rateLimit();

        Guardrails memory r = rails;
        (uint64 bid, uint64 ask, uint64 qAt) = reader.bbo(asset_);
        if (qAt == 0 || block.timestamp > qAt + r.maxQuoteAge) revert StaleQuote();
        _checkBand(bid, ask, limitPx, r.maxSlippageBps);

        if (!reduceOnly) {
            // slither-disable-next-line unused-return
            (, uint256 gross, uint64 aAt) = reader.account(coreAccount);
            if (block.timestamp > aAt + r.maxAccountAge) revert StaleAccount();
            uint256 nav = totalAssets();
            uint256 notional = uint256(sz) * uint256(limitPx) / 1e10; // 1e8 * 1e8 -> 1e6 USD
            if (notional > nav * r.maxOrderBps / 10_000) revert OrderTooLarge();
            if (gross + notional > nav * r.maxGrossBps / 10_000) revert ExposureTooHigh();
        }

        id = ++nonce;
        orders[id] = Order(asset_, isBuy, reduceOnly, tif, limitPx, sz, Status.Pending, 0, 0);
        emit OrderIntent(id, coreAccount, asset_, isBuy, limitPx, sz, reduceOnly, tif);
    }

    function cancelOrder(uint256 id) external onlyAgent {
        Order storage o = orders[id];
        if (o.status != Status.Pending) revert UnknownOrder();
        emit CancelIntent(id, coreAccount, o.asset);
    }

    /// Keeper reports what HyperCore did. Idempotent: a final order can't be reported again.
    function reportResult(uint256 id, Status status, uint64 filledSz, uint64 avgPx) external onlyKeeper {
        Order storage o = orders[id];
        if (o.status == Status.None) revert UnknownOrder();
        if (o.status != Status.Pending && o.status != Status.PartiallyFilled) revert AlreadyFinal();
        if (status == Status.None || status == Status.Pending) revert UnknownOrder();
        o.status = status;
        o.filledSz = filledSz;
        o.avgPx = avgPx;
        emit OrderResult(id, status, filledSz, avgPx);
    }

    /// Limit price must sit within the band around the HyperCore mid. Compared in units of 2x price so the
    /// mid is never rounded before the band is applied.
    function _checkBand(uint64 bid, uint64 ask, uint64 limitPx, uint16 maxSlippageBps) internal pure {
        uint256 mid2 = uint256(bid) + uint256(ask);
        uint256 band2 = mid2 * maxSlippageBps / 10_000;
        uint256 px2 = uint256(limitPx) * 2;
        if (px2 > mid2 + band2 || px2 + band2 < mid2) revert PriceOutOfBand();
    }

    function _rateLimit() internal {
        if (block.timestamp >= uint256(windowStart) + rails.window) {
            windowStart = uint64(block.timestamp);
            ordersInWindow = 0;
        }
        if (ordersInWindow >= rails.maxOrdersPerWindow) revert RateLimited();
        ordersInWindow += 1;
    }
}
