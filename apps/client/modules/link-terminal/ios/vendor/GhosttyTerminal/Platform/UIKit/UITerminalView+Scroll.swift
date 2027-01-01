//
//  UITerminalView+Scroll.swift
//  libghostty-spm
//

#if canImport(UIKit)
    import GhosttyKit
    import UIKit

    /// A pan recognizer fed by wheel and trackpad scroll events alone.
    ///
    /// A scroll event is neither a touch nor a pointer drag: it reaches a
    /// pan recognizer only through `allowedScrollTypesMask`, and the touch
    /// recognizers never see it. Refusing every other event here keeps a
    /// finger on the touch-scroll recognizer and a pointer drag on the
    /// selection one without the view's delegate having to tell them apart.
    final class TerminalScrollWheelGestureRecognizer: UIPanGestureRecognizer {
        override init(target: Any?, action: Selector?) {
            super.init(target: target, action: action)
            allowedScrollTypesMask = [.continuous, .discrete]
            cancelsTouchesInView = false
            delaysTouchesBegan = false
            delaysTouchesEnded = false
        }

        override func shouldReceive(_ event: UIEvent) -> Bool {
            event.type == .scroll
        }
    }

    /// Touch-scroll momentum state; behavior lives in +Interaction.
    struct MomentumScrollState {
        var displayLink: CADisplayLink?
        var velocity: CGPoint = .zero
        var scrollsLocally = false
        var localRow: CGFloat = 0
        var beganCaptured = false
        var promptCellHeight: CGFloat = 0
        var promptTravel: CGFloat = 0
        var promptStepped = false
        var remainingTravel: CGFloat = 0
    }

    extension UITerminalView {
        @objc func handleScrollWheelGesture(_ gesture: UIPanGestureRecognizer) {
            guard pointer.session.reported == nil else { return }
            switch gesture.state {
            case .began:
                dismissTouchSelection()
                stopMomentumScrolling()
            case .changed, .ended:
                // `.ended` still carries whatever moved since the last
                // `.changed`.
                break
            default:
                return
            }

            let translation = gesture.translation(in: self)
            gesture.setTranslation(.zero, in: self)
            TerminalDebugLog.log(
                .input,
                "scroll wheel translation=\(String(format: "%.2f", translation.x))x\(String(format: "%.2f", translation.y))",
            )

            // Ghostty's scroll C API has no key mods. The last mouse_pos
            // carries them, so a wheel event can target the cell under the
            // pointer (tmux, vim). View points: Ghostty applies
            // content_scale internally.
            let point = pointer.lastLocation ?? gesture.location(in: self)
            sendPointerPosition(at: point, remember: pointer.lastLocation == nil)

            // Always precision: UIKit hands a discrete wheel notch to the pan
            // recognizer as a point translation, not a line count, and
            // ghostty's non-precision path reads the value as lines times
            // the scroll multiplier.
            let scrollMods = TerminalScrollModifiers(precision: true)
            surface?.sendMouseScroll(
                x: Double(translation.x),
                y: Double(translation.y),
                mods: scrollMods.rawValue,
            )
        }

        @objc func handleTouchScrollGesture(
            _ gesture: UIPanGestureRecognizer,
        ) {
            #if !targetEnvironment(macCatalyst)
                if usesInlineTextSelection {
                    if gesture.state == .began {
                        touchSelection.panUsesSelection = touchSelection.range != nil && gesture.numberOfTouches == 1
                        momentumScroll.scrollsLocally = gesture.numberOfTouches == 2
                        momentumScroll.localRow = CGFloat(touchViewportOffset)
                    }
                    if touchSelection.panUsesSelection {
                        handleTouchSelectionPan(gesture)
                        return
                    }
                }
            #endif
            switch gesture.state {
            case .began:
                guard pointer.session.reported == nil else { return }
                #if !targetEnvironment(macCatalyst)
                    softwareKeyboard.tapCandidateArmed = false
                #endif
                if !usesInlineTextSelection {
                    dismissTouchSelection()
                }
                stopMomentumScrolling()
                momentumScroll.beganCaptured = isMouseCaptured
                momentumScroll.promptCellHeight = 0
                momentumScroll.promptTravel = 0
                momentumScroll.promptStepped = false
                // A swipe over a split TUI belongs to the pane under the initial
                // touch. Moving the pointer on every sample also floods DEC 1003.
                if !momentumScroll.scrollsLocally, isMouseCaptured {
                    #if !targetEnvironment(macCatalyst)
                        if promptBounds() != nil, let metrics = surface?.size() {
                            momentumScroll.promptCellHeight = CGFloat(metrics.cellHeightPixels) / resolvedDisplayScale()
                        }
                    #endif
                    let point = gesture.location(in: self)
                    let delta = gesture.translation(in: self)
                    sendPointerPosition(at: CGPoint(x: point.x - delta.x, y: point.y - delta.y))
                }
                fallthrough
            case .changed, .ended:
                guard pointer.session.reported == nil,
                      momentumScroll.scrollsLocally || momentumScroll.beganCaptured == isMouseCaptured
                else { return }
                let dy = gesture.translation(in: self).y
                gesture.setTranslation(.zero, in: self)
                if dy != 0 {
                    scrollTouchContent(by: CGPoint(x: 0, y: dy), momentum: .none)
                }
                if gesture.state == .ended {
                    // Claude accelerates repeated wheel events itself. A second
                    // fling queues more remote redraws and swallows the next tap.
                    guard momentumScroll.promptCellHeight == 0 else { return }
                    // In an alternate screen without mouse tracking, Ghostty
                    // translates wheel motion to arrows. Never fling through
                    // a menu or command history after the finger is lifted.
                    guard momentumScroll.scrollsLocally || isMouseCaptured || !usesSystemScrollback else { return }
                    startMomentumScrolling(velocity: CGPoint(x: 0, y: gesture.velocity(in: self).y))
                }

            case .cancelled, .failed:
                TerminalDebugLog.log(.input, "touch scroll cancelled")
                stopMomentumScrolling()

            default:
                break
            }
        }

        func scrollTouchContent(by delta: CGPoint, momentum: TerminalScrollModifiers.Momentum) {
            if usesInlineTextSelection, momentumScroll.scrollsLocally {
                guard let metrics = surface?.size(), let bar = core.bridge.scrollbar else { return }
                let cellHeight = CGFloat(metrics.cellHeightPixels) / resolvedDisplayScale()
                guard cellHeight > 0 else { return }
                momentumScroll.localRow = min(
                    max(0, CGFloat(bar.total) - CGFloat(bar.len)),
                    max(0, momentumScroll.localRow - delta.y / cellHeight),
                )
                _ = surface?.scrollToRow(UInt(momentumScroll.localRow.rounded()))
                core.requestImmediateTick()
                return
            }
            if momentumScroll.promptCellHeight > 0 {
                // Start at half a cell, keep sub-row movement, and never turn a
                // single coalesced touch into a burst of accelerated reports.
                let height = momentumScroll.promptCellHeight
                momentumScroll.promptTravel += delta.y
                // Leave a dead band after the first step so a slight reversal
                // at a row boundary cannot issue alternating up/down reports.
                let travel = momentumScroll.promptTravel / height
                let bias: CGFloat = momentumScroll.promptStepped ? 0.25 : 0.5
                let rows = (travel + (travel > 0 ? bias : -bias)).rounded(.towardZero)
                guard rows != 0 else { return }
                momentumScroll.promptStepped = true
                momentumScroll.promptTravel -= rows * height
                let pixels = (height * resolvedDisplayScale()).rounded()
                surface?.sendMouseScroll(x: 0, y: rows > 0 ? pixels : -pixels)
                return
            }
            // Match the finger's distance in a mouse-tracking TUI, as the
            // system scrollback driver does for the ordinary shell.
            //
            // `delta` is in view points, but ghostty's precision scroll reads
            // the offset in backing pixels (it accumulates against
            // `cell_height_px`). The scrollback driver converts with
            // `resolvedDisplayScale()` for the same reason (see
            // `applySubRowScrollOffset`); do the same here so one point of
            // finger travel is one point of content on every display scale,
            // instead of the 1/scale it shrank to when a hard-coded multiplier
            // of 1 stood in for the scale on a captured surface.
            let multiplier = resolvedDisplayScale()
            let mods = TerminalScrollModifiers(precision: true, momentum: momentum)
            surface?.sendMouseScroll(x: Double(delta.x * multiplier), y: Double(delta.y * multiplier), mods: mods.rawValue)
        }

        func startMomentumScrolling(velocity: CGPoint) {
            guard abs(velocity.x) > 50 || abs(velocity.y) > 50 else { return }

            // Always invalidate any prior momentum CADisplayLink before creating a new one so links never leak.
            momentumScroll.displayLink?.invalidate()
            momentumScroll.displayLink = nil

            momentumScroll.velocity = velocity
            // Local history has no network cost. Remote wheel events travel
            // through the encrypted RPC stream and can outlive the gesture.
            let remote = !momentumScroll.scrollsLocally && isMouseCaptured
            momentumScroll.remainingTravel = remote ? min(bounds.height / 3, 140) : .infinity
            TerminalDebugLog.log(
                .input,
                "momentum start velocity=\(String(format: "%.2f", velocity.x))x\(String(format: "%.2f", velocity.y))",
            )

            scrollTouchContent(by: .zero, momentum: .began)

            let link = CADisplayLink(
                target: self,
                selector: #selector(momentumScrollFrame(_:)),
            )
            if #available(iOS 15.0, *) {
                let maxFps = Float(window?.screen.maximumFramesPerSecond ?? UIScreen.main.maximumFramesPerSecond)
                let preferred = max(60, min(120, maxFps))
                link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: preferred, preferred: preferred)
            }
            link.add(to: .main, forMode: .common)
            momentumScroll.displayLink = link
        }

        @objc func momentumScrollFrame(_ link: CADisplayLink) {
            // Clamp dt to prevent huge scroll jumps after frame drops or zero/negative intervals on first tick.
            let rawDt = link.targetTimestamp - link.timestamp
            let dt = min(max(rawDt, 1.0 / 240.0), 1.0 / 20.0)
            // Use the same deceleration as the ordinary shell's UIScrollView,
            // independently of whether the display runs at 60 or 120 Hz.
            let remote = momentumScroll.remainingTravel.isFinite
            if remote && !isMouseCaptured {
                stopMomentumScrolling(sendTerminalEndEvent: false)
                return
            }
            let rate: UIScrollView.DecelerationRate = remote ? .fast : .normal
            let decay = pow(rate.rawValue, CGFloat(dt * 1000))

            momentumScroll.velocity.x *= decay
            momentumScroll.velocity.y *= decay

            let deltaX = momentumScroll.velocity.x * dt
            let remaining = momentumScroll.remainingTravel
            let deltaY = min(remaining, max(-remaining, momentumScroll.velocity.y * dt))
            momentumScroll.remainingTravel -= abs(deltaY)

            if remaining <= 0 || abs(momentumScroll.velocity.y) < 50 {
                stopMomentumScrolling()
                return
            }

            TerminalDebugLog.log(
                .input,
                "momentum frame velocity=\(String(format: "%.2f", momentumScroll.velocity.x))x\(String(format: "%.2f", momentumScroll.velocity.y)) delta=\(String(format: "%.2f", deltaX))x\(String(format: "%.2f", deltaY))",
            )

            scrollTouchContent(by: CGPoint(x: deltaX, y: deltaY), momentum: .changed)
        }

        func stopMomentumScrolling(sendTerminalEndEvent: Bool = true) {
            systemScrollback?.stop()
            guard momentumScroll.displayLink != nil else { return }
            TerminalDebugLog.log(.input, "momentum stop")

            if sendTerminalEndEvent {
                scrollTouchContent(by: .zero, momentum: .none)
            }

            momentumScroll.displayLink?.invalidate()
            momentumScroll.displayLink = nil
            momentumScroll.velocity = .zero
        }
    }

    extension UITerminalView {
        var isScrollbackDecelerating: Bool {
            momentumScroll.displayLink != nil || systemScrollback?.isDecelerating == true
        }

        public func returnToLiveOutput() {
            stopMomentumScrolling(sendTerminalEndEvent: false)
            dismissTouchSelection()
            _ = surface?.performBindingAction("scroll_to_bottom")
            core.requestImmediateTick()
        }

        func configureSystemScrollback() {
            guard usesSystemScrollback else {
                if let driver = systemScrollback {
                    driver.stop()
                    removeGestureRecognizer(driver.panGestureRecognizer)
                    driver.removeFromSuperview()
                }
                systemScrollback = nil
                return
            }
            guard systemScrollback == nil else { return }
            let driver = TerminalScrollbackDriver(terminal: self)
            systemScrollback = driver
            insertSubview(driver, at: 0)
            // Keep input, selection and Metal on the terminal. Only UIKit's
            // scroll physics use this transparent, bounded content surface.
            addGestureRecognizer(driver.panGestureRecognizer)
            driver.synchronize()
        }
    }

    @MainActor
    final class TerminalScrollbackDriver: UIScrollView, UIScrollViewDelegate {
        private weak var terminal: UITerminalView?
        private var synchronizing = false
        private var cellHeight: CGFloat = 0
        private var maximumRow: UInt64 = 0
        private var visibleRows: UInt64 = 0
        private var columns: UInt16 = 0
        private var observedRow: UInt64?
        private var requestedRow: UInt64?

        init(terminal: UITerminalView) {
            self.terminal = terminal
            super.init(frame: .zero)
            delegate = self
            contentInsetAdjustmentBehavior = .never
            decelerationRate = .normal
            bounces = false
            scrollsToTop = false
            showsHorizontalScrollIndicator = false
            showsVerticalScrollIndicator = true
            isAccessibilityElement = false
            accessibilityElementsHidden = true
            panGestureRecognizer.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
            panGestureRecognizer.maximumNumberOfTouches = 2
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

        // Do not intercept the terminal's taps, keyboard or selection handles.
        override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? { nil }

        func accepts(_ pan: UIPanGestureRecognizer) -> Bool {
            guard let terminal, terminal.pointer.session.reported == nil,
                  terminal.surface != nil, maximumRow > 0 else { return false }
            if let overlay = terminal.touchSelection.overlay,
               overlay.hitTest(pan.location(in: overlay), with: nil) != nil { return false }
            let twoFingers = pan.numberOfTouches == 2 && terminal.usesInlineTextSelection
            if terminal.touchSelection.range != nil && !twoFingers { return false }
            if terminal.surface?.isMouseCaptured == true && !twoFingers { return false }
            let translation = pan.translation(in: terminal)
            let velocity = pan.velocity(in: terminal)
            let hasTranslation = abs(translation.x) + abs(translation.y) > 0.5
            let dx = hasTranslation ? translation.x : velocity.x
            let dy = hasTranslation ? translation.y : velocity.y
            // Yield leading-edge horizontal rightward swipes to UINavigationController's interactive pop gesture.
            if !twoFingers, pan.location(in: terminal).x < 24, dx > abs(dy) {
                return false
            }
            return abs(dy) >= abs(dx)
        }

        func stop() {
            guard isDecelerating else { return }
            setContentOffset(contentOffset, animated: false)
        }

        func synchronize() {
            guard let terminal, let metrics = terminal.surface?.size(),
                  let bar = terminal.core.bridge.scrollbar else { return }
            let height = CGFloat(metrics.cellHeightPixels) / terminal.resolvedDisplayScale()
            guard height > 0, terminal.bounds.height > 0 else { return }
            let rowCountChanged = visibleRows != bar.len
            let geometryChanged = frame.size != terminal.bounds.size || height != cellHeight || rowCountChanged
            // The resize acknowledgement can arrive a tick after layout. Anchor
            // the last readable line above the keyboard, as on Android. Never
            // apply an old absolute row across a reflow or screen switch.
            let anchor = rowCountChanged && columns == metrics.columns && height == cellHeight &&
                visibleRows > 0 && bar.total > bar.len && !terminal.isMouseCaptured &&
                (requestedRow ?? observedRow ?? maximumRow) < maximumRow
            let previousBottom = (requestedRow ?? observedRow ?? 0) + visibleRows
            if geometryChanged { stop() }
            synchronizing = true
            defer { synchronizing = false }
            if frame != terminal.bounds { frame = terminal.bounds }
            indicatorStyle = terminal.traitCollection.userInterfaceStyle == .dark ? .white : .black
            cellHeight = height
            visibleRows = bar.len
            columns = metrics.columns
            maximumRow = bar.total > bar.len ? bar.total - bar.len : 0
            let size = CGSize(width: bounds.width, height: bounds.height + CGFloat(maximumRow) * height)
            if contentSize != size { contentSize = size }
            // Our own row acknowledgement must not erase UIKit's fractional
            // offset. Output, wheel input and jumps can independently move it.
            if anchor {
                let row = min(maximumRow, previousBottom > bar.len ? previousBottom - bar.len : 0)
                setContentOffset(CGPoint(x: 0, y: CGFloat(row) * height), animated: false)
                requestedRow = row
                if row != bar.offset {
                    _ = terminal.surface?.scrollToRow(UInt(row))
                    terminal.core.requestImmediateTick()
                }
            } else if geometryChanged || observedRow == nil ||
                (!isTracking && !isDragging && !isDecelerating && bar.offset != observedRow && bar.offset != requestedRow) {
                setContentOffset(CGPoint(x: 0, y: CGFloat(min(bar.offset, maximumRow)) * height), animated: false)
                requestedRow = nil
            }
            if bar.offset == requestedRow { requestedRow = nil }
            observedRow = bar.offset
        }

        func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
            guard let terminal else { return }
            #if !targetEnvironment(macCatalyst)
                terminal.softwareKeyboard.tapCandidateArmed = false
            #endif
            terminal.momentumScroll.displayLink?.invalidate()
            terminal.momentumScroll.displayLink = nil
            requestedRow = nil
        }

        func scrollViewDidScroll(_ scrollView: UIScrollView) {
            guard !synchronizing, cellHeight > 0, maximumRow > 0, let terminal else { return }
            if terminal.isMouseCaptured && panGestureRecognizer.numberOfTouches < 2 {
                stop()
                return
            }
            let offset = min(CGFloat(maximumRow) * cellHeight, max(0, contentOffset.y))
            let row = UInt64(floor(offset / cellHeight))
            if row != (requestedRow ?? observedRow) {
                requestedRow = row
                _ = terminal.surface?.scrollToRow(UInt(row))
            }
            terminal.surface?.applySubRowScrollOffset(
                pixelsBelowRow: (offset - CGFloat(row) * cellHeight) * terminal.resolvedDisplayScale()
            )
            terminal.core.requestImmediateTick()
        }

    }
#endif
