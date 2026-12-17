import { createApp } from "./app";
import { remoteKeyResolver } from "./auth";

export default createApp({ getKey: remoteKeyResolver });
