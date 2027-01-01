import { lazyPanel } from "~/lib/lazyPanel";
import { FileSurfaceLoading } from "./fileSurfaceChrome";

export default lazyPanel(
  () => import("./ReadOnlySourcePreview"),
  <FileSurfaceLoading className="p-4" />,
);
