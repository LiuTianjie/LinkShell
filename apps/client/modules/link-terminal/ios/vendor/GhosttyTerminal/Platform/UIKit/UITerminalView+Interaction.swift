//
//  UITerminalView+Interaction.swift
//  libghostty-spm
//
//  Created by Lakr233 on 2026/3/17.
//

#if canImport(UIKit)
    import GhosttyKit
    import UIKit

    extension UITerminalView {
        /// How far a finger may wander and still count as a tap.
        static let tapCandidateSlop: CGFloat = 10
        /// How long a press may last and still count as a tap, so a
        /// stationary hold never toggles the keyboard with inline selection
        /// off, where the long-press recognizer refuses to begin.
        static let tapCandidateMaxDuration: TimeInterval = 0.35

        override open func touchesBegan(
            _ touches: Set<UITouch>,
            with event: UIEvent?,
        ) {
            if handleIndirectPointerTouches(touches, phase: .began, event: event) {
                return
            }
            touchSelection.lastInputWasDirect = true
            if let overlay = touchSelection.overlay,
               touches.contains(where: { $0.view?.isDescendant(of: overlay) == true })
            {
                return
            }
            super.touchesBegan(touches, with: event)
            if usesInlineTextSelection {
                return
            }
            #if targetEnvironment(macCatalyst)
                becomeFirstResponder()
            #else
                if isScrollbackDecelerating {
                    // A touch during momentum is a scroll-stop, not a tap.
                    stopMomentumScrolling()
                    softwareKeyboard.tapCandidateArmed = false
                } else if let touch = touches.first,
                          // View-scoped on purpose: `allTouches` spans the
                          // whole app, and a finger resting on host chrome
                          // (sidebar, tab bar) must not swallow a tap here.
                          (event?.touches(for: self)?.count ?? touches.count) == 1
                {
                    softwareKeyboard.tapCandidateArmed = true
                    softwareKeyboard.tapCandidateStart = touch.location(in: self)
                    softwareKeyboard.tapCandidateTimestamp = touch.timestamp
                } else {
                    // A second finger means pinch (or some other
                    // multi-touch gesture) — the sequence can no longer
                    // be a tap.
                    softwareKeyboard.tapCandidateArmed = false
                }
            #endif
        }

        override open func touchesMoved(
            _ touches: Set<UITouch>,
            with event: UIEvent?,
        ) {
            if handleIndirectPointerTouches(touches, phase: .moved, event: event) {
                return
            }
            #if !targetEnvironment(macCatalyst)
                if softwareKeyboard.tapCandidateArmed, let touch = touches.first {
                    let point = touch.location(in: self)
                    let start = softwareKeyboard.tapCandidateStart
                    if hypot(point.x - start.x, point.y - start.y) > Self.tapCandidateSlop {
                        softwareKeyboard.tapCandidateArmed = false
                    }
                }
            #endif
            super.touchesMoved(touches, with: event)
        }

        override open func touchesEnded(
            _ touches: Set<UITouch>,
            with event: UIEvent?,
        ) {
            if handleIndirectPointerTouches(touches, phase: .ended, event: event) {
                return
            }
            if usesInlineTextSelection {
                super.touchesEnded(touches, with: event)
                return
            }
            #if !targetEnvironment(macCatalyst)
                if softwareKeyboard.tapCandidateArmed, let touch = touches.first {
                    softwareKeyboard.tapCandidateArmed = false
                    let duration = touch.timestamp - softwareKeyboard.tapCandidateTimestamp
                    if duration <= Self.tapCandidateMaxDuration {
                        handleTerminalTap(at: touch.location(in: self))
                    }
                }
            #endif
            super.touchesEnded(touches, with: event)
        }

        override open func touchesCancelled(
            _ touches: Set<UITouch>,
            with event: UIEvent?,
        ) {
            if handleIndirectPointerTouches(touches, phase: .cancelled, event: event) {
                return
            }
            #if !targetEnvironment(macCatalyst)
                softwareKeyboard.tapCandidateArmed = false
            #endif
            super.touchesCancelled(touches, with: event)
        }

        func setupPlatformInput() {
            addInteraction(selectionContextMenuInteraction)
            setupDropInput()
            addGestureRecognizer(TerminalScrollWheelGestureRecognizer(
                target: self,
                action: #selector(handleScrollWheelGesture(_:)),
            ))
            let pointerInteraction = UIPointerInteraction(delegate: self)
            addInteraction(pointerInteraction)
            pointer.pointerInteraction = pointerInteraction
            let hover = UIHoverGestureRecognizer(
                target: self,
                action: #selector(handlePointerHover(_:)),
            )
            hover.cancelsTouchesInView = false
            hover.delegate = self
            addGestureRecognizer(hover)
            pointer.hoverRecognizer = hover
            #if !targetEnvironment(macCatalyst)
                setupTouchScrollInput()
            #endif
        }

        #if !targetEnvironment(macCatalyst)
            func setupTouchScrollInput() {
                let gesture = UIPanGestureRecognizer(
                    target: self,
                    action: #selector(handleTouchScrollGesture(_:)),
                )
                gesture.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
                gesture.maximumNumberOfTouches = 1
                gesture.delegate = self
                addGestureRecognizer(gesture)
                touchSelection.scrollGesture = gesture

                let longPress = UILongPressGestureRecognizer(
                    target: self,
                    action: #selector(handleLongPressForSelection(_:)),
                )
                longPress.minimumPressDuration = 0.7
                longPress.allowableMovement = 10
                longPress.numberOfTouchesRequired = 1
                longPress.numberOfTapsRequired = 0
                longPress.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
                longPress.cancelsTouchesInView = false
                longPress.delegate = self
                addGestureRecognizer(longPress)
                touchSelection.longPress = longPress

                setupIndirectPointerSelectionGesture()
                setupPinchZoomGesture()
                setupTouchSelectionGestures()
            }

            func handleTerminalTap(at point: CGPoint) {
                guard let surface else { return }
                // Both hit testing and the click must use the grid before keyboard resize.
                let captured = surface.isMouseCaptured
                let showKeyboard = captured && !softwareKeyboard.isVisible && (promptBounds()?.contains(point.y) == true)
                sendTapClick(at: point)
                if !captured || showKeyboard { toggleSoftwareKeyboard() }
            }

            func promptBounds() -> Range<CGFloat>? {
                guard let surface, let grid = touchSelectionGrid() else { return nil }
                let cursor = surface.imePoint()
                let caret = Int(floor((cursor.y - cursor.height / 2 - grid.origin.y) / grid.cellSize.height))
                guard cursor.height > 0, (0 ..< grid.rows).contains(caret) else { return nil }

                // A restored transcript can contain many old ❯ lines. Only accept the
                // ruled composer containing the live caret, including wrapped rows.
                // The top rule can contain status text, so inspect just its prefix.
                func prefix(_ line: Int) -> String {
                    let start = line * grid.columns
                    let end = start + min(4, grid.columns) - 1
                    return surface.readCells(start ... end, columns: grid.columns, viewport: true)?.text ?? ""
                }
                guard let top = (0 ... caret).reversed().first(where: { prefix($0).hasPrefix("───") }),
                      top < caret else { return nil }
                let marker = prefix(top + 1).first
                guard marker == "❯" || marker == "!" else { return nil }
                guard let bottom = ((caret + 1) ..< grid.rows).first(where: { prefix($0).hasPrefix("───") }) else { return nil }
                let lower = grid.origin.y + CGFloat(top + 1) * grid.cellSize.height
                let upper = grid.origin.y + CGFloat(bottom) * grid.cellSize.height
                return lower ..< upper
            }

            /// One left click at `point`, the way a finger tap reaches the
            /// terminal: a press and a release with no drag between them.
            /// Any pointer-drag selection is over by definition — ghostty
            /// clears its selection on the click.
            func sendTapClick(at point: CGPoint) {
                guard let surface else { return }
                let mods = pointerMods()
                sendPointerPosition(at: tapClickPoint(for: point, on: surface))
                surface.sendMouseButton(
                    state: GHOSTTY_MOUSE_PRESS,
                    button: GHOSTTY_MOUSE_LEFT,
                    mods: mods,
                )
                surface.sendMouseButton(
                    state: GHOSTTY_MOUSE_RELEASE,
                    button: GHOSTTY_MOUSE_LEFT,
                    mods: mods,
                )
                pointer.lastSelectionRect = nil
                pointer.selectionStartPoint = nil
            }

            /// Where a tap's click lands. A program tracking the mouse gets
            /// the cell under the finger. Otherwise a tap below the cursor's
            /// row clicks the cursor's own cell: ghostty keeps the clicked
            /// cell pinned until the next press, and a pinned blank row
            /// stops the keyboard's resize from trimming the blank rows
            /// under it, so a tap low on a short screen pushed the lines at
            /// the top into scrollback when the keyboard came up. On the
            /// cursor's row the pin costs nothing — the cursor holds that
            /// row already — and the click still clears a selection.
            func tapClickPoint(for point: CGPoint, on surface: TerminalSurface) -> CGPoint {
                guard !surface.isMouseCaptured else { return point }
                // `imePoint` is the cursor cell's horizontal midpoint and
                // bottom edge, in view points.
                let cursor = surface.imePoint()
                guard cursor.height > 0, point.y > cursor.y else { return point }
                return CGPoint(x: cursor.x, y: cursor.y - cursor.height / 2)
            }

            /// Long press opens the touch menu; with inline selection off
            /// the recognizer never begins (see `gestureRecognizerShouldBegin`).
            @objc func handleLongPressForSelection(
                _ gesture: UILongPressGestureRecognizer,
            ) {
                guard gesture.state == .began, usesInlineTextSelection else { return }
                softwareKeyboard.tapCandidateArmed = false
                presentTouchMenu(at: gesture.location(in: self))
            }
        #endif

        /// Touches on the selection handles belong to the overlay's own pan
        /// recognizers. A single tap records, before UIKit can dismiss the
        /// edit menu, whether it began with the menu open or a fling running.
        public func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            if let overlay = touchSelection.overlay, touch.view?.isDescendant(of: overlay) == true {
                return false
            }
            if gestureRecognizer === touchSelection.scrollGesture, gestureRecognizer.numberOfTouches == 0 {
                momentumScroll.touchOrigin = touch.location(in: self)
            }
            // A captured tap belongs to the program. Do not hold it for the
            // local double/triple-tap timeout. Long press still selects locally.
            if usesInlineTextSelection, let tap = gestureRecognizer as? UITapGestureRecognizer,
               tap.numberOfTapsRequired > 1, touchSelection.tapRecognizers.contains(tap), isMouseCaptured {
                return false
            }
            if usesInlineTextSelection, gestureRecognizer === touchSelection.tapRecognizers.first {
                touchSelection.tapBeganWithMenu = isTouchMenuVisible
                touchSelection.tapStopsMomentum = isScrollbackDecelerating
                if touchSelection.tapStopsMomentum {
                    stopMomentumScrolling()
                }
            }
            return true
        }

        /// Gate the long-press recognizer at the gesture layer while inline
        /// selection is off (always on Mac Catalyst). Without this, the
        /// recognizer still enters the touch arena and can subtly delay pan
        /// recognition for hosts that opted out.
        override open func gestureRecognizerShouldBegin(
            _ gestureRecognizer: UIGestureRecognizer,
        ) -> Bool {
            if let pan = gestureRecognizer as? UIPanGestureRecognizer {
                if let systemScrollback {
                    if pan === systemScrollback.panGestureRecognizer {
                        return systemScrollback.accepts(pan)
                    }
                    if pan === touchSelection.scrollGesture, systemScrollback.accepts(pan) {
                        return false
                    }
                }
                if pan === touchSelection.scrollGesture {
                    let isSelectionExtend = usesInlineTextSelection && touchSelection.range != nil && pan.numberOfTouches == 1
                    if !isSelectionExtend {
                        let translation = pan.translation(in: self)
                        let velocity = pan.velocity(in: self)
                        let hasTranslation = abs(translation.x) + abs(translation.y) > 0.5
                        let dx = hasTranslation ? translation.x : velocity.x
                        let dy = hasTranslation ? translation.y : velocity.y
                        // Yield leading-edge horizontal rightward swipes to navigation back-swipe,
                        // and reject predominantly horizontal drags when no mouse-tracking TUI owns horizontal wheel input.
                        if pan.numberOfTouches == 1, pan.location(in: self).x < 24, dx > abs(dy) {
                            return false
                        }
                        if abs(dx) > abs(dy) * 1.25 {
                            return false
                        }
                    }
                }
            }
            if gestureRecognizer is UILongPressGestureRecognizer {
                return usesInlineTextSelection
            }
            return true
        }
    }
#endif
