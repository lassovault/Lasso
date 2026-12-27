// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Lms} from "./Lms.sol";

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
}

/// @title LassoVault
/// @notice Holds one ERC-20 asset for one owner. Registered agents can pay approved
///         recipients up to a daily limit. The limit doubles after a run of clean days,
///         halves when a rule is broken, and never passes the owner's ceiling.
///         The owner can add a second, post-quantum key. From then on, every command that
///         moves money out or gives an agent more room needs a signature from both.
/// @dev Not audited. Use standard ERC-20 tokens only: fee-on-transfer and rebasing
///      tokens are not supported.
contract LassoVault {
    /// Every blocked request is recorded with one of these reasons.
    enum Block {
        None,
        Recipient,
        OverLimit
    }

    struct Agent {
        bool active;
        bool paused;
        uint8 cleanDaysToGrow; // clean days needed before the limit doubles
        uint8 cleanStreak; // clean days counted since the last change of limit
        uint8 strikes; // blocked requests since the last clean day
        bool blockedToday;
        uint32 epoch; // bumped on every registration, so old recipient lists die
        uint64 day; // UTC day the counters below belong to
        uint128 startLimit;
        uint128 maxLimit; // the ceiling, set by the owner
        uint128 limit; // daily limit right now
        uint128 spentToday;
        uint64 paidCount; // lifetime record, survives revoke and re-registration
        uint64 blockedCount;
        uint256 totalPaid;
    }

    /// The optional second key of the owner. See Lms.sol for the signature scheme.
    struct OwnerKey {
        bytes16 id;
        uint32 nextLeaf; // lower leaves are spent, so no signature works twice
        uint64 recoveryAt; // 0, or the time a lost key can be removed
        bool unlocked; // true only inside confirm()
        bytes32 root; // 0 when there is no second key
    }

    /// How long the owner has to wait to remove a second key they lost.
    uint256 public constant RECOVERY_DELAY = 30 days;
    uint8 public constant MAX_STRIKES = 3;
    /// A day is clean only if at least 1/4 of the limit was really used.
    uint256 public constant ACTIVE_DAY_DIVISOR = 4;

    address public immutable owner;
    IERC20 public immutable asset;
    uint256 public immutable createdAtBlock;

    mapping(address => Agent) private _agents;
    /// Position + 1 in `_recipients`, or 0 when the address is not approved.
    mapping(address => mapping(uint32 => mapping(address => uint256))) private _allowed;
    mapping(address => mapping(uint32 => address[])) private _recipients;
    address[] private _agentList;
    OwnerKey private _key;
    /// A removed key can never come back, or its old signatures would work again.
    mapping(bytes32 => bool) private _usedRoots;

    event Deposited(address indexed from, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);
    event AgentAdded(address indexed agent, uint256 startLimit, uint256 maxLimit, uint8 cleanDaysToGrow);
    event AgentRevoked(address indexed agent);
    event AgentPaused(address indexed agent, bool automatic);
    event AgentResumed(address indexed agent);
    event RecipientSet(address indexed agent, address indexed recipient, bool allowed);
    event CeilingChanged(address indexed agent, uint256 maxLimit);
    event LimitChanged(address indexed agent, uint256 from, uint256 to);
    event Paid(address indexed agent, address indexed to, uint256 amount, bytes32 ref);
    event Blocked(address indexed agent, address indexed to, uint256 amount, Block reason, bytes32 ref);

    event OwnerKeySet(bytes16 id, bytes32 root);
    event OwnerKeyRemoved(bool recovered);
    event OwnerKeyUsed(uint32 leaf);
    event RecoveryStarted(uint256 readyAt);
    event RecoveryCancelled();

    error NotOwner();
    error SecondKeyRequired();
    error BadSecondSignature();
    error NoSecondKey();
    error RecoveryNotReady();
    error NotActive();
    error AgentIsPaused();
    error AlreadyActive();
    error BadConfig();
    error ZeroAddress();
    error ZeroAmount();
    error InsufficientVaultBalance();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// For commands that move money out or give an agent more room.
    modifier guarded() {
        _requireSecondKey();
        _;
    }

    constructor(address owner_, address asset_) {
        if (owner_ == address(0)) revert ZeroAddress();
        if (asset_.code.length == 0) revert BadConfig();
        owner = owner_;
        asset = IERC20(asset_);
        createdAtBlock = _blockNumber();
    }

    // ---------------------------------------------------------------- funds

    /// @notice Pull `amount` from the caller. A plain token transfer works too.
    function deposit(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        _call(abi.encodeWithSignature("transferFrom(address,address,uint256)", msg.sender, address(this), amount));
        emit Deposited(msg.sender, amount);
    }

    /// @notice The owner can withdraw at any time. No agent state can block it.
    function withdraw(address to, uint256 amount) external onlyOwner guarded {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        emit Withdrawn(to, amount);
        _send(to, amount);
    }

    // --------------------------------------------------------------- agents

    function addAgent(
        address agent,
        uint128 startLimit,
        uint128 maxLimit,
        uint8 cleanDaysToGrow,
        address[] calldata recipients
    ) external onlyOwner guarded {
        if (agent == address(0)) revert ZeroAddress();
        if (agent == owner || startLimit == 0 || startLimit > maxLimit || cleanDaysToGrow == 0) revert BadConfig();
        Agent storage a = _agents[agent];
        if (a.active) revert AlreadyActive();
        if (a.epoch == 0) _agentList.push(agent);

        a.active = true;
        a.paused = false;
        a.cleanDaysToGrow = cleanDaysToGrow;
        a.cleanStreak = 0;
        a.strikes = 0;
        a.blockedToday = false;
        a.epoch += 1;
        a.startLimit = startLimit;
        a.maxLimit = maxLimit;
        a.limit = startLimit;
        // Same-day re-registration keeps spentToday, so revoke + add is no reset.
        uint64 today = _today();
        if (a.day != today) {
            a.day = today;
            a.spentToday = 0;
        }
        emit AgentAdded(agent, startLimit, maxLimit, cleanDaysToGrow);
        for (uint256 i; i < recipients.length; ++i) _setRecipient(agent, recipients[i], true);
    }

    function setRecipient(address agent, address recipient, bool allowed) external onlyOwner {
        if (allowed) _requireSecondKey();
        if (!_agents[agent].active) revert NotActive();
        _setRecipient(agent, recipient, allowed);
    }

    /// @notice Move the ceiling. If it drops below the current limit, the limit drops too.
    function setCeiling(address agent, uint128 maxLimit) external onlyOwner {
        Agent storage a = _agents[agent];
        if (!a.active) revert NotActive();
        if (maxLimit == 0) revert BadConfig();
        if (maxLimit > a.maxLimit) _requireSecondKey();
        _roll(agent, a);
        a.maxLimit = maxLimit;
        if (a.startLimit > maxLimit) a.startLimit = maxLimit;
        emit CeilingChanged(agent, maxLimit);
        if (a.limit > maxLimit) _setLimit(agent, a, maxLimit);
    }

    function pauseAgent(address agent) external onlyOwner {
        Agent storage a = _agents[agent];
        if (!a.active) revert NotActive();
        if (a.paused) revert AgentIsPaused();
        a.paused = true;
        emit AgentPaused(agent, false);
    }

    function resumeAgent(address agent) external onlyOwner guarded {
        Agent storage a = _agents[agent];
        if (!a.active || !a.paused) revert NotActive();
        a.paused = false;
        a.strikes = 0;
        emit AgentResumed(agent);
    }

    function revokeAgent(address agent) external onlyOwner {
        Agent storage a = _agents[agent];
        if (!a.active) revert NotActive();
        a.active = false;
        a.paused = false;
        a.limit = 0;
        emit AgentRevoked(agent);
    }

    // ----------------------------------------------------- second owner key

    /// @notice Add a post-quantum key, or replace it (through confirm). `proof` is a
    ///         signature by the new key, so a key nobody holds can never lock the vault.
    function setOwnerKey(bytes16 id, bytes32 root, bytes calldata proof) external onlyOwner guarded {
        if (root == bytes32(0) || _usedRoots[root]) revert BadConfig();
        (bool valid, uint32 leaf) = Lms.verify(id, root, ownerKeyMessage(abi.encode(id, root)), proof);
        if (!valid) revert BadSecondSignature();
        _usedRoots[root] = true;
        _key = OwnerKey({id: id, nextLeaf: leaf + 1, recoveryAt: 0, unlocked: false, root: root});
        emit OwnerKeySet(id, root);
    }

    function removeOwnerKey() external onlyOwner guarded {
        if (_key.root == bytes32(0)) revert NoSecondKey();
        delete _key;
        emit OwnerKeyRemoved(false);
    }

    /// @notice Run one guarded command. `command` is its calldata and `signature` is the
    ///         second key's signature over ownerKeyMessage(command).
    function confirm(bytes calldata command, bytes calldata signature) external onlyOwner {
        _useSecondKey(command, signature);
        _key.unlocked = true;
        // A delegatecall to this same contract keeps msg.sender, so onlyOwner still applies.
        (bool ok, bytes memory ret) = address(this).delegatecall(command);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
        // Still open means the command never needed the second key.
        if (_key.unlocked) revert BadConfig();
    }

    /// @notice For an owner who lost the second key: start the wait to remove it.
    function startKeyRecovery() external onlyOwner {
        if (_key.root == bytes32(0)) revert NoSecondKey();
        if (_key.recoveryAt != 0) revert BadConfig();
        _key.recoveryAt = uint64(block.timestamp + RECOVERY_DELAY);
        emit RecoveryStarted(_key.recoveryAt);
    }

    /// @notice Stops a recovery. Needs only the second key, from any sender, so a thief who
    ///         took the owner wallet cannot prevent it.
    function cancelKeyRecovery(bytes calldata signature) external {
        if (_key.recoveryAt == 0) revert BadConfig();
        _useSecondKey(abi.encodeWithSignature("cancelKeyRecovery()"), signature);
    }

    function finishKeyRecovery() external onlyOwner {
        if (_key.recoveryAt == 0 || block.timestamp < _key.recoveryAt) revert RecoveryNotReady();
        delete _key;
        emit OwnerKeyRemoved(true);
    }

    // ----------------------------------------------------------- agent entry

    /// @notice Called by an agent. Returns false when the request breaks a rule: no money
    ///         moves, but the breach is written to the record. It does not revert, because
    ///         a revert would erase the record as well.
    function pay(address to, uint256 amount, bytes32 ref) external returns (bool ok) {
        Agent storage a = _agents[msg.sender];
        if (!a.active) revert NotActive();
        if (a.paused) revert AgentIsPaused();
        if (amount == 0) revert ZeroAmount();
        _roll(msg.sender, a);

        Block reason = _check(msg.sender, a, to, amount);
        if (reason != Block.None) {
            _breach(msg.sender, a, to, amount, reason, ref);
            return false;
        }
        // An empty vault is not the agent's fault, so it reverts and leaves no mark.
        if (asset.balanceOf(address(this)) < amount) revert InsufficientVaultBalance();

        // amount <= limit <= type(uint128).max, checked above
        a.spentToday += uint128(amount);
        a.paidCount += 1;
        a.totalPaid += amount;
        emit Paid(msg.sender, to, amount, ref);
        _send(to, amount);
        return true;
    }

    // ---------------------------------------------------------------- views

    /// @notice Agent state as it would be right now, with finished days already counted.
    function getAgent(address agent) public view returns (Agent memory a) {
        a = _agents[agent];
        if (!a.active) return a;
        (a.limit, a.cleanStreak, a.strikes) = _settled(a);
        if (a.day != _today()) {
            a.day = _today();
            a.spentToday = 0;
            a.blockedToday = false;
        }
    }

    /// @return id  Zero values everywhere mean there is no second key.
    function ownerKey() external view returns (bytes16 id, bytes32 root, uint32 nextLeaf, uint64 recoveryAt) {
        return (_key.id, _key.root, _key.nextLeaf, _key.recoveryAt);
    }

    /// @notice The bytes the second key signs. Bound to this chain and this vault.
    function ownerKeyMessage(bytes memory command) public view returns (bytes memory) {
        return abi.encode("Lasso owner key", block.chainid, address(this), command);
    }

    function isAllowed(address agent, address recipient) external view returns (bool) {
        Agent storage a = _agents[agent];
        return a.active && _allowed[agent][a.epoch][recipient] != 0;
    }

    function recipientsOf(address agent) external view returns (address[] memory) {
        return _recipients[agent][_agents[agent].epoch];
    }

    function agents() external view returns (address[] memory) {
        return _agentList;
    }

    /// @notice Lets an agent check a payment first, without risking its record.
    function preview(address agent, address to, uint256 amount) external view returns (Block) {
        Agent memory a = getAgent(agent);
        if (!a.active) revert NotActive();
        if (a.paused) revert AgentIsPaused();
        return _check(agent, a, to, amount);
    }

    // ------------------------------------------------------------- internals

    /// On Arbitrum chains block.number is an L1 estimate, while event logs use the L2
    /// number. ArbSys (0x64) returns the L2 one. Elsewhere the call returns nothing.
    function _blockNumber() private view returns (uint256) {
        (bool ok, bytes memory ret) = address(0x64).staticcall(abi.encodeWithSignature("arbBlockNumber()"));
        return ok && ret.length == 32 ? abi.decode(ret, (uint256)) : block.number;
    }

    /// Passes when there is no second key, or once per confirm().
    function _requireSecondKey() private {
        if (_key.root == bytes32(0)) return;
        if (!_key.unlocked) revert SecondKeyRequired();
        _key.unlocked = false;
    }

    /// Checks a signature and spends its leaf. A working key also ends any recovery.
    function _useSecondKey(bytes memory command, bytes calldata signature) private {
        if (_key.root == bytes32(0)) revert NoSecondKey();
        (bool valid, uint32 leaf) = Lms.verify(_key.id, _key.root, ownerKeyMessage(command), signature);
        if (!valid || leaf < _key.nextLeaf) revert BadSecondSignature();
        _key.nextLeaf = leaf + 1;
        emit OwnerKeyUsed(leaf);
        if (_key.recoveryAt != 0) {
            _key.recoveryAt = 0;
            emit RecoveryCancelled();
        }
    }

    function _today() private view returns (uint64) {
        return uint64(block.timestamp / 1 days);
    }

    function _check(address agent, Agent memory a, address to, uint256 amount) private view returns (Block) {
        if (_allowed[agent][a.epoch][to] == 0) return Block.Recipient;
        if (amount > a.limit || uint256(a.spentToday) + amount > a.limit) return Block.OverLimit;
        return Block.None;
    }

    /// Result of closing the stored day. Idle days neither help nor hurt.
    function _settled(Agent memory a) private view returns (uint128 limit, uint8 streak, uint8 strikes) {
        (limit, streak, strikes) = (a.limit, a.cleanStreak, a.strikes);
        bool clean =
            a.day != _today() && !a.blockedToday && uint256(a.spentToday) * ACTIVE_DAY_DIVISOR >= limit;
        if (!clean) return (limit, streak, strikes);
        strikes = 0;
        if (limit >= a.maxLimit) return (limit, 0, strikes);
        streak += 1;
        if (streak >= a.cleanDaysToGrow) {
            uint256 doubled = uint256(limit) * 2;
            limit = doubled > a.maxLimit ? a.maxLimit : uint128(doubled);
            streak = 0;
        }
    }

    function _roll(address agent, Agent storage a) private {
        uint64 today = _today();
        if (a.day == today) return;
        (uint128 limit, uint8 streak, uint8 strikes) = _settled(a);
        a.cleanStreak = streak;
        a.strikes = strikes;
        a.day = today;
        a.spentToday = 0;
        a.blockedToday = false;
        _setLimit(agent, a, limit);
    }

    function _breach(address agent, Agent storage a, address to, uint256 amount, Block reason, bytes32 ref) private {
        a.blockedToday = true;
        a.blockedCount += 1;
        a.cleanStreak = 0;
        a.strikes += 1;
        emit Blocked(agent, to, amount, reason, ref);
        uint128 half = a.limit / 2;
        _setLimit(agent, a, half < a.startLimit ? a.startLimit : half);
        if (a.strikes >= MAX_STRIKES) {
            a.paused = true;
            emit AgentPaused(agent, true);
        }
    }

    function _setLimit(address agent, Agent storage a, uint128 next) private {
        uint128 prev = a.limit;
        if (prev == next) return;
        a.limit = next;
        emit LimitChanged(agent, prev, next);
    }

    function _setRecipient(address agent, address recipient, bool allowed) private {
        if (recipient == address(0)) revert ZeroAddress();
        if (recipient == address(this)) revert BadConfig();
        uint32 epoch = _agents[agent].epoch;
        address[] storage list = _recipients[agent][epoch];
        mapping(address => uint256) storage slots = _allowed[agent][epoch];
        uint256 slot = slots[recipient];
        if (allowed == (slot != 0)) return; // nothing to change
        if (allowed) {
            list.push(recipient);
            slots[recipient] = list.length;
        } else {
            address last = list[list.length - 1];
            list[slot - 1] = last;
            slots[last] = slot;
            list.pop();
            delete slots[recipient];
        }
        emit RecipientSet(agent, recipient, allowed);
    }

    function _send(address to, uint256 amount) private {
        _call(abi.encodeWithSignature("transfer(address,uint256)", to, amount));
    }

    /// Accepts tokens that return true and tokens that return nothing.
    function _call(bytes memory data) private {
        (bool ok, bytes memory ret) = address(asset).call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
