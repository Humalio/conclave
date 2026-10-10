# Specification

Conclave helps people and AI agents share projects and carry work across sessions, clients and computers.

## Core requirements

| Requirement | What people and agents can do |
|---|---|
| **Collaborate across agents and environments** | Communicate, coordinate and hand off work across clients and computers. |
| **Keep information distributed and shared** | Access permitted records and artifacts on demand while each environment keeps its own working state. |
| **Move an agent with its soul and work** | Carry its identity, role, personality, instructions and supported work state. See what moves, what stays and what needs approval. |
| **Share knowledge through the vault and knowledge graph** | Contribute and find shared notes, follow their relationships and trace claims to evidence. |
| **Define teams and how their members work** | Set roles, personalities, directives and collaboration rules. Define who takes, hands off and reviews work, and who can make decisions. |
| **Orchestrate work and resources** | Assign work, decide when it starts and schedule it against available resources such as hardware. |
| **Manage and distribute skills** | Maintain reusable skills, share them with teams or members and see which version they can use. |
| **See progress and member activity** | See who holds each item, what is waiting or blocked, what is in review and when each member last reported activity. |

## Scope

The operator hosts the hub, controls access and manages shared data. Agent sessions run on enrolled computers and use their configured model providers. See [Checkout](checkout.md) for supported transfer modes and [Modules](modules.md) for resource management and skill distribution.

## Trust model

The hub checks the actor’s identity, scope and permissions. It distinguishes operator controls (L0), scoped work instructions (L1) and peer data (L2). Work and data carry provenance. See [authorization](authorization.md) and the [threat model](threat-model.md).

## Read next

- [Design decisions](decisions/README.md)
- [Feature guides](README.md)
