import { useState } from "react";

/**
 * Player name that turns into an input on click for its own seat. Everyone at
 * the table can rename themselves: the change goes through the engine as a
 * `rename` action, so it reaches every peer in a P2P room too.
 */
export function PlayerName({
  name,
  editable,
  onRename,
}: {
  name: string;
  editable: boolean;
  onRename: (name: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);

  if (!editable) return <>{name}</>;

  if (!editing) {
    return (
      <button
        type="button"
        className="classic-name-edit"
        title="Change your name"
        aria-label={`Change your name, currently ${name}`}
        onClick={(e) => {
          e.stopPropagation();
          setValue(name);
          setEditing(true);
        }}
      >
        {name}
        <span className="classic-name-pencil" aria-hidden="true">
          ✎
        </span>
      </button>
    );
  }

  const commit = () => {
    setEditing(false);
    const next = value.trim().slice(0, 18);
    if (next && next !== name) onRename(next);
  };

  return (
    <input
      className="classic-name-input"
      value={value}
      maxLength={18}
      autoFocus
      aria-label="Your name"
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
        if (e.key === "Escape") setEditing(false);
      }}
    />
  );
}
