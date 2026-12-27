// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {LassoVault} from "./LassoVault.sol";

/// @title LassoFactory
/// @notice Creates vaults and lists them. It has no owner, no fee and no power over a vault.
contract LassoFactory {
    address[] private _vaults;
    mapping(address => address[]) private _byOwner;

    event VaultCreated(address indexed owner, address indexed vault, address indexed asset);

    function createVault(address asset) external returns (address vault) {
        vault = address(new LassoVault(msg.sender, asset));
        _vaults.push(vault);
        _byOwner[msg.sender].push(vault);
        emit VaultCreated(msg.sender, vault, asset);
    }

    function vaultCount() external view returns (uint256) {
        return _vaults.length;
    }

    function vaultAt(uint256 index) external view returns (address) {
        return _vaults[index];
    }

    function vaultsOf(address owner) external view returns (address[] memory) {
        return _byOwner[owner];
    }
}
