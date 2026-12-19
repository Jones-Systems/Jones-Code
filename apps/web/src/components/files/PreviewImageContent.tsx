import { useMessages, useGT } from "gt-react";
import { useRef, useState } from "react";
import { ExpandedImageDialog } from "~/components/chat/ExpandedImageDialog";
import { ZoomableImage, type ZoomableImageHandle } from "../chat/ZoomableImage";
import { FileSurfaceFailure } from "./fileSurfaceChrome";
import { ImagePanelToolbar } from "~/jones/filePreview/ImagePanelToolbar";
import { previewDownloadFailure, type PreviewFailure } from "./previewFailure";
import { previewErrorText } from "./previewFailureMessages";

export default function PreviewImageContent(props: {
  readonly src: string;
  readonly name: string;
  readonly mimeType?: string;
  readonly onError?: (message: string) => void;
  readonly isLocalFile?: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const viewer = useRef<ZoomableImageHandle>(null);
  const [error, setError] = useState<string | null>(null);
  const [downloadTooLarge, setDownloadTooLarge] = useState<PreviewFailure | null>(null);
  const [loadAnyway, setLoadAnyway] = useState(false);
  const allowLargeFile = props.isLocalFile === true || loadAnyway || props.src.startsWith("blob:");
  const [expanded, setExpanded] = useState(false);
  // The URL the browser displayed, which differs from `src` once a large file is fetched on demand.
  const [naturalSrc, setNaturalSrc] = useState(props.src);
  if (error)
    return (
      <FileSurfaceFailure
        message={error}
        downloadSize={{ src: props.src, sizeBytes: downloadTooLarge?.sizeBytes }}
        onRetry={() => {
          setError(null);
          setDownloadTooLarge(null);
        }}
        onLoadAnyway={
          downloadTooLarge && !allowLargeFile
            ? () => {
                setError(null);
                setDownloadTooLarge(null);
                setLoadAnyway(true);
              }
            : undefined
        }
      />
    );
  return (
    <>
      <ZoomableImage
        ref={viewer}
        layout="panel"
        controls={false}
        src={props.src}
        name={props.name}
        mimeType={props.mimeType}
        allowLargeFile={allowLargeFile}
        onImageLoad={(image) => setNaturalSrc(image.currentSrc)}
        onError={() => {
          const message = gt`Unable to load image.`;
          setError(message);
          props.onError?.(message);
        }}
        onDecodeError={(cause) => {
          const tooLarge = previewDownloadFailure(cause);
          const message = previewErrorText(cause, gt`Unable to load image.`, m);
          setDownloadTooLarge(tooLarge);
          setError(message);
          if (!tooLarge) props.onError?.(message);
        }}
        renderLayout={(content, view) => (
          <>
            <ImagePanelToolbar view={view} viewer={viewer} onExpand={() => setExpanded(true)} />
            <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden p-4">{content}</div>
          </>
        )}
      />
      {expanded ? (
        <ExpandedImageDialog
          preview={{
            images: [
              {
                src: naturalSrc,
                name: props.name,
                ...(props.mimeType ? { mimeType: props.mimeType } : {}),
                actionsSource: {
                  kind: "image",
                  name: props.name,
                  src: props.src,
                  copyImageSrc: naturalSrc,
                },
              },
            ],
            index: 0,
          }}
          onClose={() => setExpanded(false)}
        />
      ) : null}
    </>
  );
}
