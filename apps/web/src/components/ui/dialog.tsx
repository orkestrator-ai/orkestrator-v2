import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { XIcon } from "lucide-react";

import {
  DEFAULT_MODAL_SIZE,
  MODAL_CONTENT_CLASS_NAME,
  MODAL_FOOTER_CLASS_NAME,
  MODAL_HEADER_CLOSE_BUTTON_CLASS_NAME,
  MODAL_HEADER_CLASS_NAME,
  MODAL_OVERLAY_CLASS_NAME,
  MODAL_SIZE_CLASS_NAME,
  MODAL_WIDTH_CLASS_NAME,
  type ModalSize,
} from "@/components/ui/modal-theme";
import { AfterParentPortal } from "@/components/ui/after-parent-portal";
import { cn } from "@/lib/utils";

const DialogHeaderCloseButtonContext = React.createContext(true);

function Dialog({ ...props }: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

function DialogTrigger({ ...props }: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogPortal({ ...props }: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return (
    <AfterParentPortal>
      <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
    </AfterParentPortal>
  );
}

function DialogClose({ ...props }: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-50",
        MODAL_OVERLAY_CLASS_NAME,
        className,
      )}
      {...props}
    />
  );
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  overlayClassName,
  size = DEFAULT_MODAL_SIZE,
  style,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean;
  overlayClassName?: string;
  /** Maximum width, inside a viewport gutter. Prefer it to a `max-w-*` class. */
  size?: ModalSize;
}) {
  return (
    <DialogPortal data-slot="dialog-portal">
      <DialogOverlay className={overlayClassName} />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        className={cn(
          "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 fixed top-[50%] left-[50%] z-50 grid max-h-[calc(100dvh-1rem)] translate-x-[-50%] translate-y-[-50%] gap-4 overflow-y-auto border p-4 duration-200 outline-none sm:p-6",
          MODAL_WIDTH_CLASS_NAME,
          MODAL_SIZE_CLASS_NAME[size],
          MODAL_CONTENT_CLASS_NAME,
          className,
        )}
        style={style}
        {...props}
      >
        <DialogHeaderCloseButtonContext.Provider value={showCloseButton}>
          {children}
        </DialogHeaderCloseButtonContext.Provider>
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            className="data-[state=open]:bg-accent data-[state=open]:text-muted-foreground absolute right-5 top-5 rounded-xs text-muted-foreground opacity-70 transition-opacity hover:opacity-100 focus-hairline focus-hairline-outset disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:size-5 [&_svg]:shrink-0"
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  const hasCloseButton = React.useContext(DialogHeaderCloseButtonContext);

  return (
    <div
      data-slot="dialog-header"
      className={cn(
        "flex flex-col gap-2",
        MODAL_HEADER_CLASS_NAME,
        hasCloseButton && MODAL_HEADER_CLOSE_BUTTON_CLASS_NAME,
        className,
      )}
      {...props}
    />
  );
}

function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div data-slot="dialog-footer" className={cn(MODAL_FOOTER_CLASS_NAME, className)} {...props} />
  );
}

function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn("text-lg leading-none font-semibold", className)}
      {...props}
    />
  );
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("text-muted-foreground text-sm", className)}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
};
