import { ledgerScenarios } from "../testSupport/ledgerScenarios";
import { MemoryLedgerStore } from "../testSupport/memoryLedgerStore";

// The ledger's scenarios on the in-memory store; ledger.integration.test.ts runs the same ones on a real MySQL.
ledgerScenarios("memory", () => Promise.resolve({ store: new MemoryLedgerStore(), stop: () => Promise.resolve() }));
