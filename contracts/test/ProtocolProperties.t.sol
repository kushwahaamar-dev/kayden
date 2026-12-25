// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {IAgentHavenNFT, IBaseRelay} from "../src/interfaces/IAgentHaven.sol";
import {AgentHavenNFT} from "../src/AgentHavenNFT.sol";
import {AgentHavenTBA, AgentHavenTBARegistry} from "../src/AgentHavenTBA.sol";
import {AgentHavenWallet, IEntryPoint} from "../src/AgentHavenWallet.sol";
import {AgentHavenPaymaster, IEntryPointPaymaster} from "../src/AgentHavenPaymaster.sol";
import {BaseRelay} from "../src/BaseRelay.sol";
import {DeFiModules} from "../src/DeFiModules.sol";

contract SinkTarget {
    uint256 public sum;

    function add(uint256 v) external payable returns (uint256) {
        sum += v;
        return sum;
    }
}

contract MockEntryPoint {
    mapping(address => uint256) public balanceOf;

    function depositTo(address account) external payable {
        balanceOf[account] += msg.value;
    }
}

contract ProtocolPropertiesTest is TestBase {
    AgentHavenNFT internal nft;
    DeFiModules internal defi;
    AgentHavenPaymaster internal paymaster;
    BaseRelay internal relay;
    AgentHavenTBA internal tbaImpl;
    AgentHavenTBARegistry internal registry;
    SinkTarget internal sink;

    MockEntryPoint internal entryPointMock;
    address internal ENTRYPOINT;
    address internal constant ALICE = address(0xA11CE);
    address internal constant BOB = address(0xB0B);
    address internal constant ATTACKER = address(0xBAD);

    function setUp() public {
        entryPointMock = new MockEntryPoint();
        ENTRYPOINT = address(entryPointMock);
        nft = new AgentHavenNFT();
        defi = new DeFiModules(address(0xAA), address(0xBB), address(0xCC));
        paymaster = new AgentHavenPaymaster(ENTRYPOINT, address(nft));
        relay = new BaseRelay(address(nft), address(defi), address(paymaster), address(0));
        tbaImpl = new AgentHavenTBA();
        registry = new AgentHavenTBARegistry(address(tbaImpl), address(nft), address(relay));
        sink = new SinkTarget();

        nft.setTBARegistry(address(registry));
        nft.setBaseRelay(address(relay));
        paymaster.setBaseRelay(address(relay));
    }

    // ═══════════════════════════════════════════════════════════════════
    //  1. NFT IDENTITY & CONSERVATION PROPERTIES
    // ═══════════════════════════════════════════════════════════════════

    function testFuzz_mintMonotonicityAndBalanceConservation(uint8 countSeed, uint256 interval) public {
        uint256 count = (uint256(countSeed) % 12) + 1;
        interval = (interval % 86371) + 30; // [30, 86400]

        uint256 prevId = 0;
        for (uint256 i = 0; i < count; i++) {
            address minter = (i % 2 == 0) ? ALICE : BOB;
            vm.prank(minter);
            uint256 id = nft.mintAgent("Agent", "QmHash", interval);
            assertTrue(id > prevId && id == i + 1, "tokenId not strictly monotonic");
            assertEq(nft.ownerOf(id), minter, "owner mismatch");
            prevId = id;
        }

        assertEq(nft.totalAgents(), count, "totalAgents mismatch");
        assertEq(nft.balanceOf(ALICE) + nft.balanceOf(BOB), count, "balance sum != totalAgents");
    }

    function testFuzz_transferConservesSupplyAndUpdatesOwner(address recipient) public {
        vm.assume(recipient != address(0) && recipient != ALICE);

        vm.prank(ALICE);
        uint256 id = nft.mintAgent("Agent", "QmHash", 60);

        uint256 balBefore = nft.balanceOf(ALICE) + nft.balanceOf(recipient);
        vm.prank(ALICE);
        nft.transferFrom(ALICE, recipient, id);

        assertEq(nft.ownerOf(id), recipient, "new owner mismatch");
        assertEq(nft.balanceOf(ALICE) + nft.balanceOf(recipient), balBefore, "supply not conserved");
    }

    function test_nftRejectsInvalidInputsAndDoubleDeactivate() public {
        vm.expectRevert(bytes("AgentHavenNFT: interval too short"));
        nft.mintAgent("Agent", "QmHash", 29);

        vm.expectRevert(bytes("AgentHavenNFT: empty name"));
        nft.mintAgent("", "QmHash", 30);

        vm.expectRevert(bytes("AgentHavenNFT: empty strategy"));
        nft.mintAgent("Agent", "", 30);

        vm.prank(ALICE);
        uint256 id = nft.mintAgent("Agent", "QmHash", 60);

        vm.prank(ALICE);
        vm.expectRevert(bytes("AgentHavenNFT: empty strategy"));
        nft.updateStrategy(id, "");

        vm.prank(ALICE);
        nft.deactivateAgent(id);

        vm.prank(ALICE);
        vm.expectRevert(bytes("AgentHavenNFT: already inactive"));
        nft.deactivateAgent(id);
    }

    // ═══════════════════════════════════════════════════════════════════
    //  2. ERC-6551 TBA OWNERSHIP & AUTHORIZATION PROPERTIES
    // ═══════════════════════════════════════════════════════════════════

    function test_tbaRejectsZeroAddressSignerAndZeroInit() public {
        // Fresh uninitialized TBA must NEVER authorize address(0)
        AgentHavenTBA fresh = new AgentHavenTBA();
        assertEq(fresh.isValidSigner(address(0), ""), bytes4(0), "zero signer must be rejected");

        // Initializing with address(0) NFT must revert (one-shot invariant)
        vm.expectRevert(bytes("TBA: zero nft"));
        fresh.initialize(address(0), 1, block.chainid, address(0));

        // Nonexistent tokenId cannot get a TBA
        vm.expectRevert(bytes("TBARegistry: nonexistent token"));
        registry.createAccount(999);
    }

    function testFuzz_tbaOwnershipFollowsNftTransfer(uint256 callVal) public {
        callVal = callVal % 1000;

        vm.prank(ALICE);
        uint256 id = nft.mintAgent("TBA Agent", "QmBrain", 60);
        address tbaAddr = registry.createAccount(id);
        AgentHavenTBA tba = AgentHavenTBA(payable(tbaAddr));

        // Cannot initialize twice
        vm.expectRevert(bytes("TBA: already initialized"));
        tba.initialize(address(nft), id, block.chainid, address(relay));

        // Zero address is never valid signer
        assertEq(tba.isValidSigner(address(0), ""), bytes4(0), "zero signer accepted");
        assertEq(tba.isValidSigner(ALICE, ""), bytes4(0x523e3260), "owner not valid signer");
        assertEq(tba.isValidSigner(BOB, ""), bytes4(0), "non-owner valid signer");

        // Owner ALICE can execute
        vm.prank(ALICE);
        tba.execute(address(sink), 0, abi.encodeWithSelector(SinkTarget.add.selector, callVal));
        assertEq(sink.sum(), callVal, "sink sum mismatch");

        // Transfer NFT ALICE -> BOB
        vm.prank(ALICE);
        nft.transferFrom(ALICE, BOB, id);

        // ALICE immediately loses access; BOB immediately gains access
        assertEq(tba.owner(), BOB, "tba owner did not update");
        assertEq(tba.isValidSigner(ALICE, ""), bytes4(0), "old owner still authorized");
        assertEq(tba.isValidSigner(BOB, ""), bytes4(0x523e3260), "new owner not authorized");

        vm.prank(ALICE);
        vm.expectRevert(AgentHavenTBA.NotAuthorized.selector);
        tba.execute(address(sink), 0, abi.encodeWithSelector(SinkTarget.add.selector, 1));

        vm.prank(BOB);
        tba.execute(address(sink), 0, abi.encodeWithSelector(SinkTarget.add.selector, 1));
        assertEq(sink.sum(), callVal + 1, "new owner execute failed");
    }

    // ═══════════════════════════════════════════════════════════════════
    //  3. ERC-4337 WALLET SIGNATURE VALIDATION PROPERTIES
    // ═══════════════════════════════════════════════════════════════════

    function testFuzz_walletSignatureValidation(uint256 privKeySeed, bytes32 userOpHash) public {
        uint256 privKey = (privKeySeed % 1e18) + 1;
        address walletOwner = vm.addr(privKey);

        AgentHavenWallet wallet = new AgentHavenWallet(ENTRYPOINT, walletOwner, address(0x1234));

        // Valid signature returns 0
        bytes32 ethSigned = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", userOpHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(privKey, ethSigned);

        IEntryPoint.PackedUserOperation memory op;
        op.signature = abi.encodePacked(r, s, v);

        vm.prank(ENTRYPOINT);
        uint256 res = wallet.validateUserOp(op, userOpHash, 0);
        assertEq(res, 0, "valid signature rejected");

        // Invalid signature (v=0 -> ecrecover returns address(0)) returns 1
        op.signature = abi.encodePacked(bytes32(0), bytes32(0), uint8(0));
        vm.prank(ENTRYPOINT);
        uint256 badRes = wallet.validateUserOp(op, userOpHash, 0);
        assertEq(badRes, 1, "ecrecover(0) must return SIG_VALIDATION_FAILED");
    }

    function test_walletRejectsZeroConstructorArgs() public {
        vm.expectRevert(bytes("AgentWallet: zero entryPoint"));
        new AgentHavenWallet(address(0), ALICE, address(0));

        vm.expectRevert(bytes("AgentWallet: zero owner"));
        new AgentHavenWallet(ENTRYPOINT, address(0), address(0));
    }

    // ═══════════════════════════════════════════════════════════════════
    //  4. PAYMASTER SOLVENCY, ACCOUNTING & VERIFICATION PROPERTIES
    // ═══════════════════════════════════════════════════════════════════

    function testFuzz_paymasterAccountingConservationAndClamping(
        uint96 depositAmt,
        uint96 maxCost,
        uint96 actualGas
    ) public {
        vm.assume(depositAmt > 0);
        vm.assume(maxCost <= depositAmt);

        vm.deal(ALICE, uint256(depositAmt));
        vm.prank(ALICE);
        paymaster.depositForAgent{value: depositAmt}(1);

        IEntryPointPaymaster.PackedUserOperation memory op;
        op.paymasterAndData = abi.encodePacked(address(paymaster), uint128(100_000), uint128(100_000), uint256(1));

        vm.prank(ENTRYPOINT);
        (bytes memory ctx, uint256 valData) = paymaster.validatePaymasterUserOp(op, bytes32(0), maxCost);
        assertEq(valData, 0, "validation failed");

        // postOp must never underflow even if actualGas > maxCost
        vm.prank(ENTRYPOINT);
        paymaster.postOp(0, ctx, actualGas, 1);

        uint256 expectedCharged = actualGas > maxCost ? maxCost : actualGas;
        assertEq(paymaster.totalSponsored(), expectedCharged, "sponsored mismatch");
        assertEq(
            paymaster.agentDeposits(1) + paymaster.totalSponsored(),
            paymaster.totalDeposits(),
            "accounting conservation violated"
        );
        assertTrue(
            entryPointMock.balanceOf(address(paymaster)) >= paymaster.totalDeposits() - paymaster.totalSponsored(),
            "solvency violated"
        );
    }

    function test_paymasterReadsAgentIdAfterGasLimits() public {
        vm.deal(ALICE, 1 ether);
        vm.prank(ALICE);
        paymaster.depositForAgent{value: 1 ether}(7);

        IEntryPointPaymaster.PackedUserOperation memory op;
        op.paymasterAndData = abi.encodePacked(address(paymaster), uint128(111_111), uint128(222_222), uint256(7));
        vm.prank(ENTRYPOINT);
        paymaster.validatePaymasterUserOp(op, bytes32(0), 0.1 ether);
        assertEq(paymaster.agentDeposits(7), 0.9 ether, "agent 7 not charged");
    }

    function test_mintRejectsNamesThatBreakTokenUriJson() public {
        vm.expectRevert(bytes("AgentHavenNFT: invalid characters"));
        nft.mintAgent("a\",\"x\":\"b", "QmHash", 60);
        vm.expectRevert(bytes("AgentHavenNFT: invalid characters"));
        nft.mintAgent("Agent", "Qm\\Hash", 60);
    }

    function test_paymasterBlocksZeroBatchVerificationAndInsolventWithdraw() public {
        uint256[] memory ids = new uint256[](1);
        uint256[] memory amounts = new uint256[](1);
        ids[0] = 42;
        amounts[0] = 0;

        // Zero-value batchDeposit must revert (cannot verify agent for free)
        vm.prank(ATTACKER);
        vm.expectRevert(bytes("Paymaster: zero deposit"));
        paymaster.batchDeposit{value: 0}(ids, amounts);
        assertTrue(!paymaster.verifiedAgents(42), "agent verified for free");

        // Excess ETH in batchDeposit must revert
        amounts[0] = 1 ether;
        vm.deal(ALICE, 2 ether);
        vm.prank(ALICE);
        vm.expectRevert(bytes("Paymaster: exact value required"));
        paymaster.batchDeposit{value: 2 ether}(ids, amounts);

        // Exact deposit succeeds
        vm.prank(ALICE);
        paymaster.batchDeposit{value: 1 ether}(ids, amounts);

        // Admin cannot withdraw committed agent deposits
        vm.expectRevert(bytes("Paymaster: exceeds surplus"));
        paymaster.withdrawAdmin(payable(ALICE), 1);

        // Direct ETH transfer creates surplus which admin CAN withdraw without violating solvency
        vm.deal(BOB, 0.5 ether);
        vm.prank(BOB);
        (bool sent,) = address(paymaster).call{value: 0.5 ether}("");
        assertTrue(sent, "direct send failed");

        paymaster.withdrawAdmin(payable(BOB), 0.5 ether);
        assertEq(entryPointMock.balanceOf(address(paymaster)), 1 ether, "deposit not forwarded to EntryPoint");
        assertEq(address(paymaster).balance, 0, "deposit left in paymaster");
    }

    // ═══════════════════════════════════════════════════════════════════
    //  5. BASERELAY HEARTBEAT TIMING & ACCESS CONTROL PROPERTIES
    // ═══════════════════════════════════════════════════════════════════

    function testFuzz_baseRelayHeartbeatScheduleAndAuth(uint32 intervalSeed, uint32 deltaEarly) public {
        uint256 interval = (uint256(intervalSeed) % 86371) + 30;
        vm.warp(10_000);
        vm.roll(100);

        vm.prank(ALICE);
        uint256 id = nft.mintAgent("Relay Agent", "QmStrat", interval);
        registry.createAccount(id);

        // Attacker cannot register or deactivate ALICE's agent
        vm.prank(ATTACKER);
        vm.expectRevert(BaseRelay.Unauthorized.selector);
        relay.registerAgent(id, interval);

        // Owner ALICE registers agent
        vm.prank(ALICE);
        relay.registerAgent(id, interval);

        uint256 scheduled = relay.getNextHeartbeat(id);
        assertEq(scheduled, 10_000 + interval, "scheduled time mismatch");

        // Calling before scheduled time MUST revert with NotYetTime
        uint256 earlyOffset = (uint256(deltaEarly) % interval) + 1;
        vm.warp(scheduled - earlyOffset);
        vm.expectRevert(BaseRelay.NotYetTime.selector);
        relay.executeHeartbeat(id);

        // Attacker cannot deactivate
        vm.prank(ATTACKER);
        vm.expectRevert(BaseRelay.Unauthorized.selector);
        relay.deactivateAgent(id);

        // At scheduled time, heartbeat succeeds and strictly advances schedule
        vm.warp(scheduled);
        relay.executeHeartbeat(id);

        assertEq(relay.getNextHeartbeat(id), scheduled + interval, "schedule did not advance");
        IBaseRelay.ActionResult memory last = relay.getLastAction(id);
        uint256 paymasterShare = (last.profit * relay.PAYMASTER_FEE_BPS()) / 10000;
        assertEq(relay.cumulativeEarnings(id) + paymasterShare, last.profit, "profit split not conserved");
    }
}
