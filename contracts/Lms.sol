// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

/// @title Lms
/// @notice Verifies LMS hash-based signatures (RFC 8554) with one parameter set:
///         LMS_SHA256_M32_H10 and LMOTS_SHA256_N32_W4. One key makes 1,024 signatures.
/// @dev Security rests on SHA-256 alone, with no elliptic curves. The signer must never use
///      the same leaf for two different messages, so callers have to track used leaves.
library Lms {
    uint256 internal constant LEAVES = 1024;
    /// 4 leaf + 4 type + 32 randomizer + 67 * 32 chains + 4 type + 10 * 32 path
    uint256 internal constant SIGNATURE_LENGTH = 2508;

    /// @param id  The 16-byte key identifier, "I" in the RFC.
    /// @param root  The top of the Merkle tree, "T[1]" in the RFC.
    /// @return valid  True when the signature is correct.
    /// @return leaf  The leaf that was used. Only meaningful when valid.
    function verify(bytes16 id, bytes32 root, bytes memory message, bytes calldata signature)
        internal
        view
        returns (bool valid, uint32 leaf)
    {
        if (signature.length != SIGNATURE_LENGTH) return (false, 0);
        leaf = uint32(bytes4(signature[0:4]));
        // type codes: 3 = LMOTS_SHA256_N32_W4, 6 = LMS_SHA256_M32_H10
        if (leaf >= LEAVES || bytes4(signature[4:8]) != 0x00000003 || bytes4(signature[2184:2188]) != 0x00000006) {
            return (false, leaf);
        }
        bytes32 node = sha256(abi.encodePacked(id, leaf, uint16(0x8181), signature[8:40], message));
        node = _oneTimeKey(id, leaf, uint256(node), signature[40:2184]);

        uint256 position = LEAVES + leaf;
        node = sha256(abi.encodePacked(id, uint32(position), uint16(0x8282), node));
        for (uint256 i; i < 10; ++i) {
            bytes32 side = bytes32(signature[2188 + i * 32:2220 + i * 32]);
            (bytes32 left, bytes32 right) = position & 1 == 1 ? (side, node) : (node, side);
            position >>= 1;
            node = sha256(abi.encodePacked(id, uint32(position), uint16(0x8383), left, right));
        }
        valid = node == root;
    }

    /// Finishes all 67 hash chains and hashes their ends into the one-time public key.
    function _oneTimeKey(bytes16 id, uint32 leaf, uint256 digest, bytes calldata chains)
        private
        view
        returns (bytes32 key)
    {
        uint256 checksum;
        for (uint256 i; i < 64; ++i) checksum += 15 - ((digest >> (252 - i * 4)) & 15);

        // ends = id (16) | leaf (4) | 0x8080 (2) | 67 chain ends
        bytes memory ends = new bytes(22 + 67 * 32);
        assembly ("memory-safe") {
            mstore(add(ends, 32), or(id, or(shl(96, leaf), shl(80, 0x8080))))
            // step = id (16) | leaf (4) | chain (2) | position (1) | value (32), 55 bytes in scratch
            let step := mload(0x40)
            mstore(step, or(id, shl(96, leaf)))
            for { let i := 0 } lt(i, 67) { i := add(i, 1) } {
                let digit := and(shr(sub(252, mul(i, 4)), digest), 15)
                if gt(i, 63) { digit := and(shr(mul(sub(66, i), 4), checksum), 15) }
                mstore8(add(step, 20), 0)
                mstore8(add(step, 21), i)
                mstore(add(step, 23), calldataload(add(chains.offset, mul(i, 32))))
                for { let j := digit } lt(j, 15) { j := add(j, 1) } {
                    mstore8(add(step, 22), j)
                    if iszero(staticcall(gas(), 2, step, 55, add(step, 23), 32)) { revert(0, 0) }
                }
                mcopy(add(add(ends, 54), mul(i, 32)), add(step, 23), 32)
            }
        }
        key = sha256(ends);
    }
}
