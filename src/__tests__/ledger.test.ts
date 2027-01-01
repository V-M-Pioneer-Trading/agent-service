import { ledgerScenarios } from "../testSupport/ledgerScenarios";
import { MemoryLedgerStore } from "../testSupport/memoryLedgerStore";

// The ledger's scenarios on the in-memory store; ledgerMongo.integration.test.ts runs the same ones on a real MongoDB.
ledgerScenarios("memory", () => Promise.resolve({ store: new MemoryLedgerStore(), stop: () => Promise.resolve() }));
