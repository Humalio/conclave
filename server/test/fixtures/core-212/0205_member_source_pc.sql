-- Each member's own PC when a checkout starts (docs/checkout.md §2.1, §8): on a team spread over two PCs, each member's old
-- copy is cleaned up on the PC it ran on, not on the team's PC. Null when no key of the member is tied to a PC.
ALTER TABLE handouts ADD COLUMN source_machine_id TEXT;
