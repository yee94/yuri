"use client"

import * as React from "react"
import { Select as BaseSelect } from "@base-ui/react/select"
import type { SelectRootChangeEventDetails } from "@base-ui/react/select";
import { useEvent } from "@reactuses/core";

import { cn } from "@/lib/utils"
import { ScrollableOverlay } from "@/components/ui/ScrollableOverlay";
import { Icon } from "@/components/icon/Icon";
import { MobileResizableSheet } from "@/components/ui/MobileResizableSheet";
import { useDeviceInfo } from "@/lib/device";
import { useI18n } from "@/lib/i18n";
import { useUIStore } from "@/stores/useUIStore";

type AsChildProps = { asChild?: boolean };
type AsChildRenderProps = {
  render?: React.ReactElement;
  children?: React.ReactNode;
};

type SelectPortalContextValue = {
  portalContainer: HTMLElement | null;
  setPortalContainer: (container: HTMLElement | null) => void;
  open: boolean;
  setOpen: (open: boolean) => void;
  triggerAriaLabel: string | null;
  setTriggerAriaLabel: (ariaLabel: string | null) => void;
};

const SelectPortalContext = React.createContext<SelectPortalContextValue | null>(null);

const resolveDialogContainer = (element: HTMLElement | null): HTMLElement | null => {
  if (!element) {
    return null;
  }
  return element.closest('[data-slot="dialog-content"], [role="dialog"]') as HTMLElement | null;
};

const createSelectOpenChangeEventDetails = (): SelectRootChangeEventDetails => {
  const details: SelectRootChangeEventDetails = {
    reason: "none",
    event: new Event("change"),
    cancel: () => {
      details.isCanceled = true;
    },
    allowPropagation: () => {
      details.isPropagationAllowed = true;
    },
    isCanceled: false,
    isPropagationAllowed: false,
    trigger: undefined,
  };

  return details;
};

type SelectRootProps<Value extends string = string> = Omit<
  React.ComponentProps<typeof BaseSelect.Root>,
  "value" | "defaultValue" | "onValueChange"
> & {
  value?: Value;
  defaultValue?: Value;
  onValueChange?: (value: Value, eventDetails: SelectRootChangeEventDetails) => void;
};

function Select<Value extends string = string>({
  onValueChange,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  modal = false,
  ...props
}: SelectRootProps<Value>) {
  const [portalContainer, setPortalContainer] = React.useState<HTMLElement | null>(null);
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const [triggerAriaLabel, setTriggerAriaLabel] = React.useState<string | null>(null);
  const open = controlledOpen ?? uncontrolledOpen;
  const openRef = React.useRef(open);
  openRef.current = open;
  const handleOpenChange = useEvent((nextOpen: boolean, eventDetails: SelectRootChangeEventDetails) => {
    onOpenChange?.(nextOpen, eventDetails);
    if (eventDetails.isCanceled) return;
    openRef.current = nextOpen;
    if (controlledOpen === undefined) setUncontrolledOpen(nextOpen);
  });
  const setOpen = useEvent((nextOpen: boolean) => {
    if (nextOpen === openRef.current) return;
    handleOpenChange(nextOpen, createSelectOpenChangeEventDetails());
  });
  const portalContextValue = React.useMemo<SelectPortalContextValue>(() => ({
    portalContainer,
    setPortalContainer,
    open,
    setOpen,
    triggerAriaLabel,
    setTriggerAriaLabel,
  }), [open, portalContainer, setOpen, triggerAriaLabel]);

  const handleValueChange = React.useCallback(
    (value: unknown, eventDetails: SelectRootChangeEventDetails) => {
      if (typeof value === "string") {
        onValueChange?.(value as Value, eventDetails);
      }
    },
    [onValueChange]
  );

  return (
    <SelectPortalContext.Provider value={portalContextValue}>
      <BaseSelect.Root
        {...props}
        open={open}
        modal={modal}
        onOpenChange={handleOpenChange}
        onValueChange={handleValueChange}
      />
    </SelectPortalContext.Provider>
  )
}

function SelectGroup({
  ...props
}: React.ComponentProps<typeof BaseSelect.Group>) {
  return <BaseSelect.Group data-slot="select-group" {...props} />
}

type SelectValueProps = Omit<React.ComponentProps<typeof BaseSelect.Value>, "children"> & {
  placeholder?: React.ReactNode;
  children?: React.ReactNode | ((value: string | undefined) => React.ReactNode);
};

function SelectValue({ placeholder, children, ...props }: SelectValueProps) {
  return (
    <BaseSelect.Value data-slot="select-value" {...props}>
      {(value: unknown) => {
        const resolvedValue =
          typeof value === "string" || value === undefined
            ? value
            : value === null
              ? undefined
              : String(value);

        if (typeof children === "function") {
          return children(resolvedValue);
        }
        if (children !== undefined && children !== null) return children;
        if (resolvedValue === undefined || resolvedValue === "") {
          return placeholder as React.ReactNode;
        }
        return resolvedValue;
      }}
    </BaseSelect.Value>
  )
}

function SelectTrigger({
  className,
  size = "default",
  children,
  asChild,
  onPointerDownCapture,
  onFocusCapture,
  ...props
}: React.ComponentProps<typeof BaseSelect.Trigger> & AsChildProps & {
  size?: "sm" | "default" | "lg" | "chip"
}) {
  const portalContext = React.useContext(SelectPortalContext);
  const triggerAriaLabel = typeof props["aria-label"] === "string" ? props["aria-label"] : null;

  React.useEffect(() => {
    portalContext?.setTriggerAriaLabel(triggerAriaLabel);
  }, [portalContext?.setTriggerAriaLabel, triggerAriaLabel]);

  const syncPortalContainer = React.useCallback((target: EventTarget | null) => {
    if (!portalContext) {
      return;
    }
    const element = target instanceof HTMLElement ? target : null;
    portalContext.setPortalContainer(resolveDialogContainer(element));
  }, [portalContext]);

  const asChildRender: AsChildRenderProps | null = asChild && React.isValidElement(children)
    ? { render: children as React.ReactElement }
    : null;
  return (
    <BaseSelect.Trigger
      data-slot="select-trigger"
      data-size={size}
      className={cn(
        "border-input data-[placeholder]:text-muted-foreground [&_svg:not([class*='text-'])]:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive flex w-fit items-center justify-between gap-2 rounded-lg border bg-transparent px-2 py-2 typography-ui-label whitespace-nowrap shadow-none outline-none focus-visible:outline-none hover:bg-interactive-hover data-[popup-open]:bg-interactive-active focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50 data-[size=default]:h-6 data-[size=sm]:h-6 data-[size=lg]:h-8 data-[size=lg]:py-1.5 data-[size=chip]:h-7 data-[size=chip]:py-1 *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-2 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      onPointerDownCapture={(event) => {
        syncPortalContainer(event.currentTarget);
        onPointerDownCapture?.(event);
      }}
      onFocusCapture={(event) => {
        syncPortalContainer(event.currentTarget);
        onFocusCapture?.(event);
      }}
      {...props}
      {...(asChildRender ?? {})}
    >
      {asChildRender ? undefined : (<>
        {children}
        <BaseSelect.Icon>
          <Icon name="arrow-down-s" className="size-4 opacity-50" />
        </BaseSelect.Icon>
      </>)}
    </BaseSelect.Trigger>
  )
}

type SelectContentExtra = {
  position?: "popper" | "item-aligned";
  fitContent?: boolean;
  portalToBody?: boolean;
  sideOffset?: number;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  /** Space to keep clear of the viewport edge; defaults to 8px so the popup never touches the window edge. */
  collisionPadding?: React.ComponentProps<typeof BaseSelect.Positioner>["collisionPadding"];
  /** Defaults to shifting on both axes so the popup stays fully on-screen instead of flipping past the opposite edge. */
  collisionAvoidance?: React.ComponentProps<typeof BaseSelect.Positioner>["collisionAvoidance"];
};

function SelectContent({
  className,
  children,
  position = "popper",
  fitContent = false,
  portalToBody = false,
  sideOffset,
  side,
  align,
  collisionPadding = 8,
  collisionAvoidance = { side: "shift", align: "shift" },
  ...props
}: React.ComponentProps<typeof BaseSelect.Popup> & SelectContentExtra) {
  const portalContext = React.useContext(SelectPortalContext);
  const { t } = useI18n();
  const isMobile = useUIStore((state) => state.isMobile);
  const { isMobile: deviceIsMobile } = useDeviceInfo();
  const mobileSheetId = React.useId();
  const alignItemWithTrigger = position === "item-aligned";
  const portalContainer = portalContext?.portalContainer ?? null;
  const selectOpen = portalContext?.open ?? false;
  const handleMobileOpenChange = useEvent((nextOpen: boolean) => {
    portalContext?.setOpen(nextOpen);
  });

  if (isMobile || deviceIsMobile) {
    return (
      <MobileResizableSheet
        id={`mobile-select-sheet-${mobileSheetId}`}
        open={selectOpen}
        onOpenChange={handleMobileOpenChange}
        fitContent
        ariaLabel={portalContext?.triggerAriaLabel ?? t('mobile.select.sheetAria')}
        closeAriaLabel={t('mobile.surface.closeAria')}
        resizeAriaLabel={t('mobile.sessions.sheet.resizeAria')}
        bodyClassName="px-2"
      >
        <BaseSelect.Positioner
          alignItemWithTrigger={false}
          className="!static !inset-auto !w-full !transform-none pointer-events-auto"
        >
          <BaseSelect.Popup
            {...props}
            data-slot="select-content"
            className={cn(
              className,
              "relative !max-h-none !w-full !min-w-0 !max-w-none bg-transparent text-foreground shadow-none outline-none"
            )}
          >
            <ScrollableOverlay
              fillContainer={false}
              outerClassName="max-h-[calc(72dvh-5rem)]"
              className="flex max-h-[calc(72dvh-5rem)] w-full flex-col gap-1 py-1"
              disableHorizontal
              preventOverscroll
            >
              {children}
            </ScrollableOverlay>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </MobileResizableSheet>
    );
  }

  return (
    <BaseSelect.Portal container={portalToBody ? undefined : portalContainer || undefined}>
      <BaseSelect.Positioner
        alignItemWithTrigger={alignItemWithTrigger}
        sideOffset={sideOffset}
        side={side}
        align={align}
        collisionPadding={collisionPadding}
        collisionAvoidance={collisionAvoidance}
        className="absolute z-[120] pointer-events-auto"
      >
        <BaseSelect.Popup
          data-slot="select-content"
          style={{
            color: 'var(--surface-elevated-foreground)',
          }}
          className={cn(
            "yuri-mobile-overlay-surface yuri-popup-surface pointer-events-auto transition-all duration-150 ease-out data-[starting-style]:opacity-0 data-[starting-style]:scale-95 data-[ending-style]:opacity-0 data-[ending-style]:scale-95 relative z-[120] max-h-[var(--available-height)] min-w-[8rem] origin-[var(--transform-origin)] overflow-x-hidden rounded-xl",
            !alignItemWithTrigger &&
              "data-[side=bottom]:translate-y-1 data-[side=left]:-translate-x-1 data-[side=right]:translate-x-1 data-[side=top]:-translate-y-1",
            fitContent && "w-max min-w-0",
            className
          )}
          {...props}
        >
          <ScrollableOverlay
            outerClassName={cn(
              "max-h-[var(--available-height)]",
              fitContent ? "w-max" : "w-full"
            )}
            className={cn(
              "flex flex-col gap-0.5 p-1",
              !alignItemWithTrigger &&
                (fitContent
                  ? "w-max min-w-0 scroll-my-1"
                  : "w-full min-w-[var(--anchor-width)] scroll-my-1")
            )}
            preventOverscroll
          >
            {children}
          </ScrollableOverlay>
        </BaseSelect.Popup>
      </BaseSelect.Positioner>
    </BaseSelect.Portal>
  )
}

function SelectLabel({
  className,
  ...props
}: React.ComponentProps<typeof BaseSelect.GroupLabel>) {
  return (
    <BaseSelect.GroupLabel
      data-slot="select-label"
      className={cn("text-muted-foreground px-2 py-1.5 typography-meta", className)}
      {...props}
    />
  )
}

function SelectItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof BaseSelect.Item>) {
  return (
    <BaseSelect.Item
      data-slot="select-item"
      className={cn(
        "data-[highlighted]:bg-interactive-hover hover:bg-interactive-hover data-[selected]:bg-interactive-selection data-[selected]:text-interactive-selection-foreground data-[selected]:font-medium [&_svg:not([class*='text-'])]:text-muted-foreground relative flex w-full cursor-pointer items-center gap-2 rounded-lg py-1.5 pr-8 pl-2 typography-ui-label outline-none select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
        className
      )}
      {...props}
    >
      <span className="absolute right-2 flex size-3.5 items-center justify-center">
        <BaseSelect.ItemIndicator>
          <Icon name="check" className="size-4 text-primary" />
        </BaseSelect.ItemIndicator>
      </span>
      <BaseSelect.ItemText>{children}</BaseSelect.ItemText>
    </BaseSelect.Item>
  )
}

function SelectSeparator({
  className,
  ...props
}: React.ComponentProps<typeof BaseSelect.Separator>) {
  return (
    <BaseSelect.Separator
      data-slot="select-separator"
      className={cn("yuri-popup-separator bg-border pointer-events-none -mx-1 my-1 h-px", className)}
      {...props}
    />
  )
}

export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
}
