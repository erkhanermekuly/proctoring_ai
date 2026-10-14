import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { easeOutQuart, itemAngle, spinTarget } from "../lib/hubMath";
import { BrandMark } from "./BrandLogo";
import { Icon } from "./Icon";
import type { NavItem } from "./Shell";
import "../styles/hub.css";

const STAGE = 420;
const RADIUS = 160;
const SPIN_MS = 1800;
const OPEN_DELAY_MS = 260;

interface SectionHubProps<V extends string> {
  items: NavItem<V>[];
  onOpen: (view: V) => void;
}

function reducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/**
 * Круговой навигатор разделов (страница «Обзор», все роли): пункты меню стоят по кольцу вокруг
 * знака платформы; выбор раскручивает кольцо, как рулетку, пока выбранный раздел не встанет под
 * золотой указатель сверху, после чего раздел открывается. Те же пункты и права, что в боковом
 * меню (App.tsx). При prefers-reduced-motion раздел открывается сразу.
 */
export function SectionHub<V extends string>({ items, onOpen }: SectionHubProps<V>) {
  const { t } = useTranslation();
  const labelId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const ticks = useRef<SVGGElement>(null);
  const rotation = useRef(0);
  const frame = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const [spinning, setSpinning] = useState(false);
  const [scale, setScale] = useState(1);
  const count = items.length;

  // Масштаб под ширину контейнера: сцена всегда 420 px в своих координатах.
  useLayoutEffect(() => {
    const element = wrapRef.current;
    if (!element || typeof ResizeObserver === "undefined") return undefined;
    const update = () => setScale(Math.min(1, element.clientWidth / STAGE));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const place = (angle: number) => {
    buttons.current.forEach((button, index) => {
      if (!button) return;
      const a = itemAngle(index, count) + angle;
      button.style.transform = `translate(-50%, -50%) rotate(${a}deg) translate(${RADIUS}px) rotate(${-a}deg)`;
    });
    if (ticks.current) ticks.current.setAttribute("transform", `rotate(${angle} ${STAGE / 2} ${STAGE / 2})`);
  };

  useLayoutEffect(() => {
    place(rotation.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [count]);

  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const choose = (index: number) => {
    if (spinning) return;
    const item = items[index];
    setSelected(index);
    if (reducedMotion()) {
      onOpen(item.id);
      return;
    }
    setSpinning(true);
    const from = rotation.current;
    const to = spinTarget(from, itemAngle(index, count));
    const started = performance.now();
    const step = (now: number) => {
      const progress = Math.min(1, (now - started) / SPIN_MS);
      rotation.current = from + (to - from) * easeOutQuart(progress);
      place(rotation.current);
      if (progress < 1) frame.current = requestAnimationFrame(step);
      else {
        frame.current = null;
        timer.current = setTimeout(() => onOpen(item.id), OPEN_DELAY_MS);
      }
    };
    frame.current = requestAnimationFrame(step);
  };

  const current = selected === null ? null : items[selected];
  const ringTicks = Array.from({ length: 36 }, (_, index) => index * 10);
  return (
    <section className={`hub${spinning ? " spinning" : ""}`} aria-labelledby={labelId}>
      <h2 id={labelId} className="sr-only">
        {t("hub.label")}
      </h2>
      <div className="hub-wrap" ref={wrapRef} style={{ height: STAGE * scale }}>
        <div className="hub-stage" style={{ transform: `scale(${scale})` }}>
          <svg className="hub-rings" viewBox={`0 0 ${STAGE} ${STAGE}`} aria-hidden="true" focusable="false">
            <circle className="hub-ring-outer" cx="210" cy="210" r="204" />
            <g className="hub-ring-ticks">
              {ringTicks.map((deg) => (
                <line key={deg} x1="210" y1="10" x2="210" y2={deg % 90 === 0 ? 20 : 15} transform={`rotate(${deg} 210 210)`} />
              ))}
            </g>
            <circle className="hub-ring-dash" cx="210" cy="210" r="122" />
            <g ref={ticks} className="hub-ring-gems">
              {items.map((item, index) => {
                const a = itemAngle(index, count) + 180 / Math.max(count, 1);
                return <path key={item.id} d="M210 44l6 6-6 6-6-6z" transform={`rotate(${a + 90} 210 210)`} />;
              })}
            </g>
            <path className="hub-pointer" d="M210 2l9 14h-18z" />
          </svg>
          {items.map((item, index) => (
            <button
              key={item.id}
              ref={(element) => {
                buttons.current[index] = element;
              }}
              type="button"
              className={`hub-item${selected === index ? " selected" : ""}`}
              style={{ animationDelay: `${120 + index * 45}ms` }}
              aria-label={t("hub.open", { section: item.label })}
              title={item.label}
              disabled={spinning && selected !== index}
              onClick={() => choose(index)}
              onMouseEnter={() => setHovered(index)}
              onMouseLeave={() => setHovered((value) => (value === index ? null : value))}
              onFocus={() => setHovered(index)}
              onBlur={() => setHovered((value) => (value === index ? null : value))}
            >
              <Icon name={item.icon} size={20} variant={selected === index ? "fill" : "outline"} />
              {item.badge ? <span className="hub-item-badge">{item.badge}</span> : null}
            </button>
          ))}
          <div className="hub-core" aria-hidden="true">
            <span className={`hub-core-face${current ? " hidden-face" : ""}`}>
              <BrandMark size={48} />
            </span>
            <span className={`hub-core-face hub-core-section${current ? "" : " hidden-face"}`}>
              {current && <Icon name={current.icon} size={34} variant="fill" />}
            </span>
          </div>
        </div>
      </div>
      <p className="hub-caption" aria-live="polite">
        {current ? t("hub.opening", { section: current.label }) : hovered !== null ? items[hovered].label : t("hub.hint")}
      </p>
    </section>
  );
}
