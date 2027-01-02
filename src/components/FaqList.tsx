"use client";

import { useState, type ReactNode } from "react";

export default function FaqList({ items }: { items: { q: string; a: ReactNode }[] }) {
  const [openSet, setOpenSet] = useState<Set<number>>(new Set());
  const toggle = (i: number) => {
    setOpenSet((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  };

  return (
    <div>
      <style>{`
        .faq-item { border: 1.5px solid var(--border); border-radius: 12px; background: transparent;
          padding: 0 20px; margin-bottom: 20px; }
        .faq-summary { all: unset; box-sizing: border-box; cursor: pointer; width: 100%; font-size: 18px;
          font-weight: 700; padding: 18px 0; display: flex; justify-content: space-between;
          align-items: center; gap: 12px; color: var(--fg); }
        .faq-icon { font-weight: 700; color: var(--accent); font-size: 21px; line-height: 1; flex-shrink: 0;
          transition: transform .25s ease; }
        .faq-icon.open { transform: rotate(180deg); }
        .faq-panel { display: grid; grid-template-rows: 0fr; transition: grid-template-rows .3s ease; }
        .faq-panel.open { grid-template-rows: 1fr; }
        .faq-panel-inner { overflow: hidden; }
        .faq-panel p { font-size: 16px; padding-bottom: 18px; margin: 0; }
      `}</style>
      {items.map((item, i) => {
        const open = openSet.has(i);
        return (
          <div className="faq-item" key={item.q}>
            <button className="faq-summary" onClick={() => toggle(i)} aria-expanded={open}>
              <span>{item.q}</span>
              <span className={`faq-icon${open ? " open" : ""}`}>▾</span>
            </button>
            <div className={`faq-panel${open ? " open" : ""}`}>
              <div className="faq-panel-inner">
                <p>{item.a}</p>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
