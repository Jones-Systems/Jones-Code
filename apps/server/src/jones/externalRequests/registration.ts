import * as Layer from "effect/Layer";

import * as Delivery from "./ExternalRequestDelivery.ts";
import * as Service from "./ExternalRequestService.ts";

export const layer = Service.layer.pipe(Layer.provide(Delivery.layer));
