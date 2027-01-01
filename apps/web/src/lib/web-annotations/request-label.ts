import {
  parseWebAnnotationRequestMarker,
  type WebAnnotationRequestOperation,
} from "@orkestrator/protocol/web-annotations";

const OPERATION: Record<WebAnnotationRequestOperation, string> = {
  discuss: "discussion",
  implement: "change request",
};

/** How a web annotation request is named where its brief is not shown. */
export function webAnnotationRequestLabel(
  operation: WebAnnotationRequestOperation,
  annotationCount: number,
): string {
  return `Web annotation request · ${OPERATION[operation]} · ${annotationCount} note${annotationCount === 1 ? "" : "s"}`;
}

/** The name of the request whose brief `text` is, or null for any other text. */
export function webAnnotationBriefLabel(text: string): string | null {
  const marker = parseWebAnnotationRequestMarker(text);
  return marker ? webAnnotationRequestLabel(marker.operation, marker.annotationCount) : null;
}
