import { reviewTransportFactory } from "@t3tools/client-runtime/jones/remoteAdmission/reviewHttp";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";

export const createReviewTransport = reviewTransportFactory(connectionAtomRuntime, appAtomRegistry);
