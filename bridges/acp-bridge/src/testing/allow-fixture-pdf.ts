import { EMBEDDED_BINARY_ATTACHMENT_FORMATS } from "../acp-provider-config.js";

// Preloaded only by the isolated PDF route tests. The shipped table is empty.
Object.assign(EMBEDDED_BINARY_ATTACHMENT_FORMATS, { "acp-fixture": ["pdf"] });
