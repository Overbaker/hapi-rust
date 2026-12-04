import type { ReactNode, Ref } from 'react'

type IconProps = {
    className?: string
    /** Lets a caller hand the SVG to a direct-DOM animation (e.g. the low-rate ticker). */
    ref?: Ref<SVGSVGElement>
}

function createIcon(paths: ReactNode, props: IconProps, strokeWidth = 1.5) {
    return (
        <svg
            ref={props.ref}
            className={props.className ?? 'h-4 w-4'}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            {paths}
        </svg>
    )
}

export function CloseIcon(props: IconProps) {
    return createIcon(
        <path d="M6 18 18 6M6 6l12 12" />,
        props,
        2
    )
}

export function ArrowLeftIcon(props: IconProps) {
    return createIcon(
        <path d="M19 12H5m7-7-7 7 7 7" />,
        props,
        2
    )
}

export function ArrowRightIcon(props: IconProps) {
    return createIcon(
        <path d="M5 12h14m-7-7 7 7-7 7" />,
        props,
        2
    )
}

export function MinusIcon(props: IconProps) {
    return createIcon(
        <path d="M5 12h14" />,
        props,
        2
    )
}

export function PlusIcon(props: IconProps) {
    return createIcon(
        <path d="M12 5v14M5 12h14" />,
        props,
        2
    )
}

export function ShareIcon(props: IconProps) {
    return createIcon(
        <path d="M9 8.25H7.5a2.25 2.25 0 0 0-2.25 2.25v9a2.25 2.25 0 0 0 2.25 2.25h9a2.25 2.25 0 0 0 2.25-2.25v-9a2.25 2.25 0 0 0-2.25-2.25H15m0-3-3-3m0 0-3 3m3-3v12" />,
        props
    )
}

export function PlusCircleIcon(props: IconProps) {
    return createIcon(
        <path d="M12 9v6m3-3H9m12 0a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />,
        props
    )
}

export function CopyIcon(props: IconProps) {
    return createIcon(
        <>
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </>,
        props,
        2
    )
}

export function CheckIcon(props: IconProps) {
    return createIcon(
        <polyline points="20 6 9 17 4 12" />,
        props,
        2
    )
}

export function MarkAllReadIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="m3 5 2 2 4-4" />
            <path d="M13 5h8" />
            <path d="m3 12 2 2 4-4" />
            <path d="M13 12h8" />
            <path d="m3 19 2 2 4-4" />
            <path d="M13 19h8" />
        </>,
        props,
        2
    )
}

export function InfoIcon(props: IconProps) {
    return createIcon(
        <>
            <circle cx="12" cy="12" r="9" />
            <path d="M12 11v5" />
            <path d="M12 8h.01" />
        </>,
        props,
        2
    )
}

export function ArchiveIcon(props: IconProps) {
    return createIcon(
        <>
            <rect width="20" height="5" x="2" y="3" rx="1" />
            <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
            <path d="M10 12h4" />
        </>,
        props,
        2
    )
}

export function PinOffIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M12 17v5" />
            <path d="M15 9.34V4h2V2H7.66" />
            <path d="M9 9v4l-2 2h8" />
            <path d="M5 17h12" />
            <path d="m2 2 20 20" />
        </>,
        props,
        2
    )
}

export function ForkIcon(props: IconProps) {
    return createIcon(
        <>
            <circle cx="6" cy="4" r="1.5" />
            <circle cx="18" cy="4" r="1.5" />
            <circle cx="18" cy="20" r="1.5" />
            <path d="M6 5.5v4.75A5.75 5.75 0 0 0 11.75 16H16.5" />
            <path d="M12 16a5.75 5.75 0 0 0 5.75-5.75V5.5" />
        </>,
        props,
        2
    )
}

export function RewindIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M3 12a9 9 0 1 0 3-6.7" />
            <polyline points="3 4 3 10 9 10" />
        </>,
        props,
        2
    )
}

export function RefreshIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M21 12a9 9 0 1 1-3-6.7" />
            <polyline points="21 3 21 9 15 9" />
        </>,
        props,
        2
    )
}

/** Composer schedule-send clock — circle + hands (matches ComposerButtons). */
export function ScheduleIcon(props: IconProps) {
    return createIcon(
        <>
            <circle cx="12" cy="12" r="9" />
            <polyline points="12 7 12 12 15.5 14" />
        </>,
        props,
        2
    )
}

/**
 * Power/standby mark — a stopped or archived session's presence badge. Drawn
 * heavier than the other icons (stroke 3.6 of 24) because it renders at 10px.
 */
export function StoppedBadgeIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M7.2 6.2a8.6 8.6 0 1 0 9.6 0" />
            <path d="M12 2v8.4" />
        </>,
        props,
        3.6
    )
}

/** Crescent moon — a hibernated session sleeping until the next message wakes it. */
export function HibernatedIcon(props: IconProps) {
    return createIcon(
        <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />,
        props,
        2
    )
}

/**
 * Filled crescent moon — a hibernated session's 10px presence badge on the
 * agent icon, kept filled so its silhouette stays crisp at tiny size.
 */
export function HibernatedBadgeIcon(props: IconProps) {
    return (
        <svg
            ref={props.ref}
            className={props.className ?? 'h-2.5 w-2.5'}
            viewBox="0 0 24 24"
            fill="currentColor"
            stroke="none"
            aria-hidden="true"
        >
            <path d="M12.5 2.5a7.5 7.5 0 0 0 9 9 9.5 9.5 0 1 1-9-9Z" />
        </svg>
    )
}

/** Raised hand — a session waiting for permission approval. */
export function HandIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2" />
            <path d="M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2" />
            <path d="M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8" />
            <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
        </>,
        props,
        2
    )
}

/** Speech bubble — a session waiting for the user's reply. */
export function MessageIcon(props: IconProps) {
    return createIcon(
        <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />,
        props,
        2
    )
}

export function MessagePlusIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
            <path d="M12 8v6M9 11h6" />
        </>,
        props,
        1.75
    )
}

/** Spinner spokes; callers add the spin animation and color. */
export function LoaderIcon(props: IconProps) {
    return createIcon(
        <>
            <line x1="12" y1="2" x2="12" y2="6" />
            <line x1="12" y1="18" x2="12" y2="22" />
            <line x1="4.93" y1="4.93" x2="7.76" y2="7.76" />
            <line x1="16.24" y1="16.24" x2="19.07" y2="19.07" />
            <line x1="2" y1="12" x2="6" y2="12" />
            <line x1="18" y1="12" x2="22" y2="12" />
            <line x1="4.93" y1="19.07" x2="7.76" y2="16.24" />
            <line x1="16.24" y1="7.76" x2="19.07" y2="4.93" />
        </>,
        props,
        2
    )
}

/** Word-wrap toggle — lines with a wrap-around arrow on the last line. */
export function WrapIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M3 6h18" />
            <path d="M3 12h13a3 3 0 0 1 0 6h-4" />
            <polyline points="15 15 12 18 15 21" />
            <path d="M3 18h4" />
        </>,
        props,
        2
    )
}

export function FolderIcon(props: IconProps) {
    return createIcon(
        <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.38a2 2 0 0 1 1.6.8l.9 1.2a2 2 0 0 0 1.6.8h5.52A2.5 2.5 0 0 1 21 10.3v6.2a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5z" />,
        props,
        1.75
    )
}

export function FileIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M14 3H7.5A2.5 2.5 0 0 0 5 5.5v13A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V8z" />
            <path d="M14 3v5h5" />
        </>,
        props,
        1.75
    )
}

export function SidebarIcon(props: IconProps) {
    return createIcon(
        <>
            <rect x="3" y="4" width="18" height="16" rx="2.5" />
            <path d="M9 4v16" />
        </>,
        props,
        1.75
    )
}

export function ExpandIcon(props: IconProps) {
    return createIcon(
        <path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7" />,
        props,
        1.75
    )
}

export function CollapseIcon(props: IconProps) {
    return createIcon(
        <path d="M20 10h-6V4M14 10l7-7M4 14h6v6M10 14l-7 7" />,
        props,
        1.75
    )
}

export function FolderPlusIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.38a2 2 0 0 1 1.6.8l.9 1.2a2 2 0 0 0 1.6.8h5.52A2.5 2.5 0 0 1 21 10.3v6.2a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5z" />
            <path d="M12 10.5v5M9.5 13h5" />
        </>,
        props,
        1.75
    )
}

export function GitBranchIcon(props: IconProps) {
    return createIcon(
        <>
            <circle cx="6" cy="5.5" r="2" />
            <circle cx="6" cy="18.5" r="2" />
            <circle cx="18" cy="7.5" r="2" />
            <path d="M6 7.5v9M18 9.5a6 6 0 0 1-6 6H6" />
        </>,
        props,
        1.75
    )
}

export function HomeIcon(props: IconProps) {
    return createIcon(
        <path d="M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5.5h-5V20H5a1 1 0 0 1-1-1z" />,
        props,
        1.75
    )
}

export function DriveIcon(props: IconProps) {
    return createIcon(
        <>
            <path d="M3 14.5 5.6 6.8A2 2 0 0 1 7.5 5.5h9a2 2 0 0 1 1.9 1.3l2.6 7.7" />
            <rect x="3" y="14.5" width="18" height="5" rx="1.5" />
            <path d="M7 17h.01" />
        </>,
        props,
        1.75
    )
}

export function ComputerIcon(props: IconProps) {
    return createIcon(
        <>
            <rect x="3" y="4" width="18" height="12" rx="2" />
            <path d="M8 20h8M12 16v4" />
        </>,
        props,
        1.75
    )
}

export function ComputerPlusIcon(props: IconProps) {
    return createIcon(
        <>
            <rect x="3" y="4" width="18" height="12" rx="2" />
            <path d="M8 20h8M12 16v4" />
            <path d="M12 7v6M9 10h6" />
        </>,
        props,
        1.75
    )
}

export function ClockIcon(props: IconProps) {
    return createIcon(
        <>
            <circle cx="12" cy="12" r="8.5" />
            <path d="M12 7.5V12l3 2" />
        </>,
        props,
        1.75
    )
}

export function ChevronRightIcon(props: IconProps) {
    return createIcon(
        <path d="m9 6 6 6-6 6" />,
        props,
        1.75
    )
}
