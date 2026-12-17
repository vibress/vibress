import packageMetadata from "../package.json" with { type: "json" };

/** Version of the platform host contract used during plugin compatibility admission. */
export const PLATFORM_KERNEL_VERSION: string = packageMetadata.version;
