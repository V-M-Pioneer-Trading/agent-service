import { MemoryCopyStore } from "../testSupport/memoryCopyStore";
import { copyScenarios } from "../testSupport/copyScenarios";

// The scenarios of the stored copy on the in-memory store; copy.integration.test.ts runs the same ones on a real MySQL.
copyScenarios("memory", () => Promise.resolve({ store: new MemoryCopyStore(), stop: () => Promise.resolve() }));
