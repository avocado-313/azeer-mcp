import { setupServer } from "msw/node";

/** Shared MSW server; tests register per-case handlers via mockServer.use(). */
export const mockServer = setupServer();

export const BASE = "http://azeer.test";
