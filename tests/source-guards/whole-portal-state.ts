import type { SourceGuard } from "./guard";
import {
  WEB_SOURCE_ROOT,
  dynamicImportOf,
  moduleReferences,
  resolveWebModule,
  type ModuleReference,
} from "./web-modules";

const PROVIDER = "apps/web/src/components/federation/FederationProvider";

function bringsWholeState(reference: ModuleReference): boolean {
  return (
    !reference.typeOnly &&
    (reference.kind === "export-all" ||
      reference.kind === "dynamic" ||
      reference.specifiers.some(
        ({ imported, typeOnly }) => !typeOnly && (imported === "useFederation" || imported === "*"),
      ))
  );
}

/**
 * A plain ban with an empty baseline: item 2010 moved the last consumers to
 * the selector hooks and removed `useFederation()`, so any way back to the
 * whole portal state (the old name, a namespace or re-export of the provider)
 * is a finding.
 */
export const wholePortalState: SourceGuard = {
  id: "whole-portal-state",
  advice: "Use useFederationScope and a portal selector instead of importing useFederation.",
  productionRoots: [WEB_SOURCE_ROOT],
  appliesTo: ({ path }) => path.startsWith(`${WEB_SOURCE_ROOT}/`),
  mayOffend: (source) => source.includes("FederationProvider"),
  visit(program, file) {
    const findings: number[] = [];
    const check = (reference: ModuleReference) => {
      if (
        bringsWholeState(reference) &&
        resolveWebModule(file.path, reference.specifier) === PROVIDER
      ) {
        findings.push(reference.start);
      }
    };
    for (const reference of moduleReferences(program, file.source)) check(reference);
    return {
      handlers: {
        ImportExpression(node) {
          const reference = dynamicImportOf(node);
          if (reference) check(reference);
        },
      },
      finish: () => findings,
    };
  },
};
