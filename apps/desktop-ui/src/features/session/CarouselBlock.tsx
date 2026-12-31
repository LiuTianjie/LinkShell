import { memo, useState, type ReactNode } from "react";
import { IconButton, usePrimitiveLabels } from "@/primitives";
import "./CarouselBlock.css";

interface CarouselBlockProps {
  slides: readonly string[];
  renderSlide: (slide: string, index: number) => ReactNode;
}

/**
 * Interactive slide carousel for Antigravity `carousel` fenced blocks (`<!-- slide -->`),
 * keeping embedded images, zoomable lightboxes, and nested code blocks intact.
 */
export const CarouselBlock = memo(function CarouselBlock({
  slides,
  renderSlide,
}: CarouselBlockProps) {
  const labels = usePrimitiveLabels();
  const [index, setIndex] = useState(0);

  if (slides.length === 0) return null;
  if (slides.length === 1) {
    return <div className="ls-carousel__single">{renderSlide(slides[0]!, 0)}</div>;
  }

  const safeIndex = Math.min(index, slides.length - 1);
  const step = (delta: number) => {
    setIndex((current) => {
      const clamped = Math.min(current, slides.length - 1);
      return (clamped + delta + slides.length) % slides.length;
    });
  };

  return (
    <section
      className="ls-carousel"
      aria-roledescription="carousel"
      aria-label={labels.carousel}
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          step(-1);
        } else if (event.key === "ArrowRight") {
          event.preventDefault();
          step(1);
        }
      }}
    >
      <div className="ls-carousel__bar">
        <div className="ls-carousel__dots">
          {slides.map((_, dotIndex) => (
            <button
              key={dotIndex}
              type="button"
              className="ls-carousel__dot"
              aria-label={`${dotIndex + 1} / ${slides.length}`}
              aria-current={dotIndex === safeIndex ? "true" : undefined}
              onClick={() => setIndex(dotIndex)}
            />
          ))}
        </div>
        <div className="ls-carousel__controls">
          <span className="ls-carousel__counter">
            {safeIndex + 1} / {slides.length}
          </span>
          <IconButton
            icon="chevron-left"
            size="icon-sm"
            variant="ghost"
            label={labels.prevSlide}
            onClick={() => step(-1)}
          />
          <IconButton
            icon="chevron-right"
            size="icon-sm"
            variant="ghost"
            label={labels.nextSlide}
            onClick={() => step(1)}
          />
        </div>
      </div>
      <div key={safeIndex} className="ls-carousel__body">
        {renderSlide(slides[safeIndex]!, safeIndex)}
      </div>
    </section>
  );
});
