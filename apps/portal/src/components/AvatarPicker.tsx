import { useId } from "react";
import {
  AVATAR_REGISTRY,
  MemberAvatarKey,
  AvatarItem,
} from "../lib/avatars";
import { usePortalLocale } from "../lib/i18n";

interface AvatarPickerProps {
  selectedKey: MemberAvatarKey;
  onSelect: (key: MemberAvatarKey) => void;
  disabled?: boolean;
}

export function AvatarPicker({
  selectedKey,
  onSelect,
  disabled = false,
}: AvatarPickerProps) {
  const { tp } = usePortalLocale();
  const groupName = useId();

  return (
    <div
      className="ap-avatar-grid"
      role="radiogroup"
      aria-label={tp("Choose your avatar")}
    >
      {AVATAR_REGISTRY.map((item: AvatarItem) => {
        const isSelected = selectedKey === item.key;
        const localizedName = tp(item.name);
        return (
          <label
            key={item.key}
            className={`ap-avatar-option${isSelected ? " is-selected" : ""}${disabled ? " is-disabled" : ""}`}
          >
            <input
              type="radio"
              name={groupName}
              value={item.key}
              checked={isSelected}
              aria-label={tp("{name} avatar", { name: localizedName })}
              disabled={disabled}
              onChange={() => onSelect(item.key)}
            />
            <span className="ap-avatar-preview-wrap">
              <img
                src={item.url}
                alt=""
                className="ap-avatar-preview-img"
                loading="lazy"
                decoding="async"
                width={56}
                height={56}
              />
              {isSelected && (
                <span className="ap-avatar-check" aria-hidden="true">
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="3.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                </span>
              )}
            </span>
            <span className="ap-avatar-name">{localizedName}</span>
          </label>
        );
      })}
    </div>
  );
}
