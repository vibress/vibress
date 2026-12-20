import React, { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { listMediaApi, uploadMediaApi, ApiMediaAsset } from "../lib/api";
import { useAdminLocale } from "../lib/admin-locale";
import {
  X,
  Search,
  UploadCloud,
  CheckCircle2,
  Film,
  Music,
  FileText,
  Image as ImageIcon,
  ImageOff,
  Loader2,
} from "lucide-react";

export interface MediaPickerProps {
  onSelectAsset?: (asset: ApiMediaAsset) => void;
  onSelectAssets?: (assets: ApiMediaAsset[]) => void;
  multiple?: boolean;
  allowedTypes?: Array<"image" | "video" | "audio" | "file">;
  onClose?: () => void;
}

const MediaPickerImageThumbnail: React.FC<{ asset: ApiMediaAsset }> = ({
  asset,
}) => {
  const [loadFailed, setLoadFailed] = useState(false);
  const [attemptedUnsplashFallback, setAttemptedUnsplashFallback] =
    useState(false);

  const unsplashFallback =
    (asset.metadata as Record<string, any> | null)?.unsplash?.urls?.thumb ||
    (asset.metadata as Record<string, any> | null)?.unsplash?.urls?.small ||
    (asset.metadata as Record<string, any> | null)?.unsplash?.urls?.regular;

  const currentSrc = !attemptedUnsplashFallback
    ? asset.url || unsplashFallback
    : unsplashFallback;

  if (!currentSrc || loadFailed) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center bg-muted/40 text-muted-foreground p-2 text-center">
        <ImageOff className="w-7 h-7 opacity-40 mb-1" />
        <span className="text-[10px] font-medium text-muted-foreground/80 truncate max-w-full">
          Unavailable
        </span>
      </div>
    );
  }

  return (
    <img
      src={currentSrc}
      alt={asset.displayName}
      className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
      onError={() => {
        if (
          !attemptedUnsplashFallback &&
          unsplashFallback &&
          asset.url !== unsplashFallback
        ) {
          setAttemptedUnsplashFallback(true);
        } else {
          setLoadFailed(true);
        }
      }}
    />
  );
};

export const MediaPicker: React.FC<MediaPickerProps> = ({
  onSelectAsset,
  onSelectAssets,
  multiple = false,
  allowedTypes,
  onClose,
}) => {
  const { tr } = useAdminLocale();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [selectedType, setSelectedType] = useState<string>(
    allowedTypes?.[0] || "all",
  );
  const [selectedAssetIds, setSelectedAssetIds] = useState<Set<string>>(
    new Set(),
  );
  const [uploadError, setUploadError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedType(allowedTypes?.[0] || "all");
  }, [allowedTypes]);

  useEffect(() => {
    if (!onClose) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [onClose]);

  const filterType =
    selectedType === "all"
      ? undefined
      : (selectedType as "image" | "video" | "audio" | "file");

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["media", { search, assetType: filterType }],
    queryFn: () => listMediaApi({ search, assetType: filterType, limit: 50 }),
  });

  const uploadMutation = useMutation({
    mutationFn: (file: File) => uploadMediaApi(file),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ["media"] });
      setUploadError(null);
      if (!multiple && onSelectAsset) {
        onSelectAsset(res.media);
      }
    },
    onError: (err: unknown) => {
      const e = err instanceof Error ? err : new Error(String(err));
      setUploadError(e.message || "Upload failed");
    },
  });

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setUploadError(null);
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (file) {
        uploadMutation.mutate(file);
      }
    }
  };

  const toggleSelect = (asset: ApiMediaAsset) => {
    if (!multiple) {
      if (onSelectAsset) {
        onSelectAsset(asset);
      }
      return;
    }

    const next = new Set(selectedAssetIds);
    if (next.has(asset.id)) {
      next.delete(asset.id);
    } else {
      next.add(asset.id);
    }
    setSelectedAssetIds(next);
  };

  const handleConfirmMultiple = () => {
    if (!onSelectAssets || !data) return;
    const selectedList = data.items.filter((item) =>
      selectedAssetIds.has(item.id),
    );
    onSelectAssets(selectedList);
  };

  const formatSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && onClose) {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = originalOverflow;
    };
  }, [onClose]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div className="fixed inset-0 bg-black/65 backdrop-blur-md flex items-center justify-center z-[1000] p-4 animate-in fade-in duration-200">
      <div role="dialog" aria-modal="true" aria-label={tr("Select Media Asset")} className="studio-glassy-modal bg-card/90 dark:bg-[#1a1c20]/95 backdrop-blur-2xl border border-border/80 dark:border-white/10 rounded-2xl w-[800px] max-w-full max-h-[85vh] flex flex-col shadow-2xl overflow-hidden text-foreground transition-all">
        {/* Header */}
        <div className="flex justify-between items-center px-6 py-4 border-b border-border/60 dark:border-white/10">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center">
              <ImageIcon className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-foreground">
                {tr("Select Media Asset")}
              </h3>
              <p className="text-xs text-muted-foreground">
                {tr("Choose existing media or upload new files")}
              </p>
            </div>
          </div>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted/80 dark:hover:bg-white/10 transition"
              aria-label={tr("Close")}
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Toolbar */}
        <div className="flex justify-between items-center px-6 py-3 bg-muted/40 dark:bg-white/[0.02] border-b border-border/60 dark:border-white/10 gap-3 flex-wrap">
          <div className="flex items-center gap-2 flex-1 min-w-[200px]">
            <div className="relative flex-1">
              <Search className="w-4 h-4 absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                placeholder={tr("Search filename...")}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full ps-9 pe-3 py-1.5 rounded-lg border border-border/80 bg-background/80 dark:bg-white/[0.05] text-foreground text-xs placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 transition"
                aria-label={tr("Search media")}
              />
            </div>

            {!allowedTypes && (
              <select
                value={selectedType}
                onChange={(e) => setSelectedType(e.target.value)}
                className="px-3 py-1.5 rounded-lg border border-border/80 bg-background/80 dark:bg-white/[0.05] text-foreground text-xs focus:outline-none focus:ring-2 focus:ring-primary/40 cursor-pointer"
                aria-label={tr("Filter by media type")}
              >
                <option value="all">{tr("All Types")}</option>
                <option value="image">{tr("Images")}</option>
                <option value="video">{tr("Videos")}</option>
                <option value="audio">{tr("Audio")}</option>
                <option value="file">{tr("Files")}</option>
              </select>
            )}
          </div>

          <label className="flex items-center gap-1.5 px-4 py-1.5 bg-primary text-primary-foreground font-medium rounded-lg text-xs hover:opacity-90 transition cursor-pointer shadow-sm">
            {uploadMutation.isPending ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>{tr("Uploading...")}</span>
              </>
            ) : (
              <>
                <UploadCloud className="w-3.5 h-3.5" />
                <span>{tr("Upload File")}</span>
              </>
            )}
            <input
              type="file"
              onChange={handleFileChange}
              className="hidden"
              disabled={uploadMutation.isPending}
            />
          </label>
        </div>

        {uploadError && (
          <div className="px-6 py-2 bg-destructive/10 text-destructive text-xs border-b border-destructive/20 flex items-center justify-between">
            <span>{uploadError}</span>
            <button
              onClick={() => setUploadError(null)}
              className="text-xs underline font-medium"
            >
              {tr("Dismiss")}
            </button>
          </div>
        )}

        {/* Content grid */}
        <div className="flex-1 overflow-y-auto p-6">
          {isLoading && (
            <div className="py-16 flex flex-col items-center justify-center gap-2 text-muted-foreground">
              <Loader2 className="w-6 h-6 animate-spin text-primary" />
              <span className="text-sm">{tr("Loading media assets...")}</span>
            </div>
          )}

          {isError && (
            <div className="py-12 text-center text-destructive text-sm">
              {tr("Failed to load media:")} {(error as Error).message}
            </div>
          )}

          {data && data.items.length === 0 && !isLoading && (
            <div className="py-16 flex flex-col items-center justify-center text-center gap-3 text-muted-foreground">
              <div className="w-12 h-12 rounded-2xl bg-muted/60 dark:bg-white/[0.04] flex items-center justify-center">
                <UploadCloud className="w-6 h-6 opacity-60" />
              </div>
              <div>
                <p className="text-sm font-medium text-foreground">
                  {tr("No media assets found")}
                </p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {tr("Upload images, videos or documents to use them here")}
                </p>
              </div>
            </div>
          )}

          {data && data.items.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
              {data.items.map((asset) => {
                const isSelected = selectedAssetIds.has(asset.id);
                return (
                  <div
                    key={asset.id}
                    data-testid="media-picker-item"
                    onClick={() => toggleSelect(asset)}
                    className={`group relative rounded-xl overflow-hidden cursor-pointer border transition-all duration-200 ${
                      isSelected
                        ? "border-primary ring-2 ring-primary/30 bg-primary/5"
                        : "border-border/80 dark:border-white/10 bg-card dark:bg-white/[0.04] hover:border-primary/50 hover:shadow-md"
                    }`}
                  >
                    <div className="h-28 bg-muted/50 dark:bg-white/[0.03] flex items-center justify-center overflow-hidden relative">
                      {asset.assetType === "image" ? (
                        <MediaPickerImageThumbnail asset={asset} />
                      ) : (
                        <div className="text-muted-foreground flex items-center justify-center">
                          {asset.assetType === "video" && (
                            <Film className="w-8 h-8 text-rose-500/80" />
                          )}
                          {asset.assetType === "audio" && (
                            <Music className="w-8 h-8 text-amber-500/80" />
                          )}
                          {asset.assetType === "file" && (
                            <FileText className="w-8 h-8 text-blue-500/80" />
                          )}
                        </div>
                      )}

                      {isSelected && (
                        <div className="absolute top-2 right-2 bg-primary text-primary-foreground rounded-full p-0.5 shadow">
                          <CheckCircle2 className="w-4 h-4" />
                        </div>
                      )}
                    </div>

                    <div className="p-2.5">
                      <div
                        className="text-xs font-semibold text-foreground truncate"
                        title={asset.displayName}
                      >
                        {asset.displayName}
                      </div>
                      <div className="text-[11px] text-muted-foreground mt-0.5 flex justify-between items-center">
                        <span>{formatSize(asset.sizeBytes)}</span>
                        <span className="uppercase text-[10px] font-medium tracking-wider px-1.5 py-0.5 rounded bg-muted/70 dark:bg-white/[0.06]">
                          {asset.extension}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3.5 border-t border-border/60 dark:border-white/10 flex justify-between items-center bg-muted/30 dark:bg-white/[0.02]">
          <span className="text-xs text-muted-foreground">
            {multiple
              ? `${selectedAssetIds.size} ${tr("item(s) selected")}`
              : tr("Click an asset to insert it directly")}
          </span>

          {multiple && (
            <button
              onClick={handleConfirmMultiple}
              disabled={selectedAssetIds.size === 0}
              className="px-4 py-1.5 bg-primary text-primary-foreground font-medium rounded-lg text-xs hover:opacity-90 disabled:opacity-50 transition"
            >
              {tr("Select")} {selectedAssetIds.size} {tr("Asset(s)")}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
};
