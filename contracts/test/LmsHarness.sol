// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Lms} from "../Lms.sol";

/// @dev Test only. Never deployed with the product.
contract LmsHarness {
    function verify(bytes16 id, bytes32 root, bytes memory message, bytes calldata signature) external view returns (bool, uint32) {
        return Lms.verify(id, root, message, signature);
    }
}
