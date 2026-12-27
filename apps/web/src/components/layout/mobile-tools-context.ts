import { createContext } from "react";

/** Lets a nested chooser dismiss Tools after committing a selection. */
export const CloseMobileToolsContext = createContext<(() => void) | null>(null);

/** False while the toolbar sits in the phone layout's closed tools popover. */
export const MobileToolsOpenContext = createContext(true);
