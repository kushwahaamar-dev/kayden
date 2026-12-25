// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {AgentHavenNFT} from "../src/AgentHavenNFT.sol";
import {AgentHavenTBA, AgentHavenTBARegistry} from "../src/AgentHavenTBA.sol";
import {BaseRelay} from "../src/BaseRelay.sol";
import {DeFiModules} from "../src/DeFiModules.sol";
import {AgentHavenPaymaster} from "../src/AgentHavenPaymaster.sol";

contract DummyTarget {
    uint256 public counter;

    function ping(uint256 x) external returns (uint256) {
        counter += x;
        return counter;
    }
}

contract MockEntryPoint {
    function depositTo(address) external payable {}
}

contract GasBenchmarkTest is TestBase {
    AgentHavenNFT internal nft;
    DeFiModules internal defi;
    AgentHavenPaymaster internal paymaster;
    BaseRelay internal relay;
    AgentHavenTBA internal tbaImpl;
    AgentHavenTBARegistry internal registry;
    DummyTarget internal target;

    address internal ENTRYPOINT;

    function setUp() public {
        ENTRYPOINT = address(new MockEntryPoint());
        nft = new AgentHavenNFT();
        defi = new DeFiModules(address(0xAA), address(0xBB), address(0xCC));
        paymaster = new AgentHavenPaymaster(ENTRYPOINT, address(nft));
        relay = new BaseRelay(address(nft), address(defi), address(paymaster), address(0));
        tbaImpl = new AgentHavenTBA();
        registry = new AgentHavenTBARegistry(address(tbaImpl), address(nft), address(relay));
        target = new DummyTarget();

        nft.setTBARegistry(address(registry));
        nft.setBaseRelay(address(relay));
        paymaster.setBaseRelay(address(relay));
    }

    function test_gasBenchmarks() public {
        vm.warp(1000);
        vm.roll(100);

        uint256 g0 = gasleft();
        uint256 tokenId = nft.mintAgent("Alpha Agent", "QmStrategyHash0G1234567890", 60);
        uint256 gasMint = g0 - gasleft();
        emit log_named_uint("gas_mintAgent", gasMint);

        g0 = gasleft();
        string memory uri = nft.tokenURI(tokenId);
        uint256 gasTokenURI = g0 - gasleft();
        assertTrue(bytes(uri).length > 0, "empty uri");
        emit log_named_uint("gas_tokenURI", gasTokenURI);

        g0 = gasleft();
        address tbaAddr = registry.createAccount(tokenId);
        uint256 gasCreateAccount = g0 - gasleft();
        emit log_named_uint("gas_createAccount", gasCreateAccount);

        // Prepare 5-call multicall on TBA
        address[] memory targets = new address[](5);
        uint256[] memory values = new uint256[](5);
        bytes[] memory calldatas = new bytes[](5);
        for (uint256 i = 0; i < 5; i++) {
            targets[i] = address(target);
            values[i] = 0;
            calldatas[i] = abi.encodeWithSelector(DummyTarget.ping.selector, i + 1);
        }

        g0 = gasleft();
        AgentHavenTBA(payable(tbaAddr)).multicall(targets, values, calldatas);
        uint256 gasMulticall5 = g0 - gasleft();
        emit log_named_uint("gas_tba_multicall_5", gasMulticall5);

        // Register & execute heartbeat
        relay.registerAgent(tokenId, 60);
        vm.warp(1060);
        g0 = gasleft();
        relay.executeHeartbeat(tokenId);
        uint256 gasHeartbeat = g0 - gasleft();
        emit log_named_uint("gas_executeHeartbeat", gasHeartbeat);

        // Batch deposit for 10 agents
        uint256[] memory ids = new uint256[](10);
        uint256[] memory amounts = new uint256[](10);
        for (uint256 i = 0; i < 10; i++) {
            ids[i] = i + 1;
            amounts[i] = 0.01 ether;
        }
        vm.deal(address(this), 1 ether);
        g0 = gasleft();
        paymaster.batchDeposit{value: 0.1 ether}(ids, amounts);
        uint256 gasBatchDeposit10 = g0 - gasleft();
        emit log_named_uint("gas_batchDeposit_10", gasBatchDeposit10);
    }
}
