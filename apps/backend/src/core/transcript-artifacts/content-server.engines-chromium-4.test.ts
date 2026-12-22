/**
 * The chromium engine, part 4 of 4: the network block against WebRTC.
 * The tests are defined once in `content-server.engines-lane-4-test-support.ts`;
 * this file runs them for chromium in its own `bun test --parallel` worker.
 */
import { defineEngineLane4 } from "./content-server.engines-lane-4-test-support.js";

defineEngineLane4("chromium");
