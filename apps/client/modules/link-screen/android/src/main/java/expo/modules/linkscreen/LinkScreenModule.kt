package expo.modules.linkscreen

import android.view.View
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.Collections
import java.util.WeakHashMap

class LinkScreenModule : Module() {
  private val activeViews = Collections.newSetFromMap(WeakHashMap<LinkScreenView, Boolean>())

  override fun definition() = ModuleDefinition {
    Name("LinkScreen")

    OnActivityEntersBackground {
      val snapshot = synchronized(activeViews) { activeViews.toList() }
      for (view in snapshot) {
        view.setApplicationActive(false)
      }
    }

    OnActivityEntersForeground {
      val snapshot = synchronized(activeViews) { activeViews.toList() }
      for (view in snapshot) {
        view.setApplicationActive(true)
      }
    }

    OnDestroy {
      val snapshot = synchronized(activeViews) {
        activeViews.toList().also { activeViews.clear() }
      }
      for (view in snapshot) {
        view.dispose()
      }
    }

    View(LinkScreenView::class) {
      Events("onState")

      Prop("url") { view: LinkScreenView, value: String? ->
        synchronized(activeViews) { activeViews.add(view) }
        view.setUrl(value ?: "")
      }

      Prop("maxFps") { view: LinkScreenView, value: Int? ->
        synchronized(activeViews) { activeViews.add(view) }
        view.setMaxFps(value ?: 120)
      }

      Prop("active", true) { view: LinkScreenView, value: Boolean ->
        synchronized(activeViews) { activeViews.add(view) }
        view.setActive(value)
      }

      Prop("audio", false) { view: LinkScreenView, value: Boolean ->
        synchronized(activeViews) { activeViews.add(view) }
        view.setAudio(value)
      }

      Prop("mic", false) { view: LinkScreenView, value: Boolean ->
        synchronized(activeViews) { activeViews.add(view) }
        view.setMicEnabled(value)
      }

      Prop("micMode", "handsfree") { view: LinkScreenView, value: String? ->
        synchronized(activeViews) { activeViews.add(view) }
        view.setMicMode(value ?: "handsfree")
      }

      Prop("micTalking", false) { view: LinkScreenView, value: Boolean ->
        synchronized(activeViews) { activeViews.add(view) }
        view.setMicTalking(value)
      }

      Prop("micAutoSwitch", true) { view: LinkScreenView, value: Boolean ->
        synchronized(activeViews) { activeViews.add(view) }
        view.setMicAutoSwitch(value)
      }

      Prop("micInstallToken", 0) { view: LinkScreenView, value: Int ->
        synchronized(activeViews) { activeViews.add(view) }
        view.setMicInstallToken(value)
      }

      Prop("liveVoice", false) { view: LinkScreenView, value: Boolean ->
        synchronized(activeViews) { activeViews.add(view) }
        view.setLiveVoice(value)
      }

      Prop("liveMode", "tutor") { view: LinkScreenView, value: String? ->
        synchronized(activeViews) { activeViews.add(view) }
        view.setLiveMode(value ?: "tutor")
      }

      Prop("liveVoiceMode", "handsfree") { view: LinkScreenView, value: String? ->
        synchronized(activeViews) { activeViews.add(view) }
        view.setLiveVoiceMode(value ?: "handsfree")
      }

      Prop("liveTalking", false) { view: LinkScreenView, value: Boolean ->
        synchronized(activeViews) { activeViews.add(view) }
        view.setLiveTalking(value)
      }

      Prop("liveBargeInToken", 0) { view: LinkScreenView, value: Int ->
        synchronized(activeViews) { activeViews.add(view) }
        view.setLiveBargeInToken(value)
      }

      Prop("liveSpeechEndToken", 0) { view: LinkScreenView, value: Int ->
        synchronized(activeViews) { activeViews.add(view) }
        view.setLiveSpeechEndToken(value)
      }

      Prop("liveOverlayEpoch", 0) { view: LinkScreenView, value: Int ->
        synchronized(activeViews) { activeViews.add(view) }
        view.setLiveOverlayEpoch(value)
      }

      OnViewDestroys { view: LinkScreenView ->
        synchronized(activeViews) { activeViews.remove(view) }
        view.dispose()
      }

      GroupView<LinkScreenView> {
        AddChildView<View> { parent, child, index ->
          synchronized(activeViews) { activeViews.add(parent) }
          parent.addRnChild(child, index)
        }
        GetChildCount { parent ->
          parent.getRnChildCount()
        }
        GetChildViewAt<View> { parent, index ->
          parent.getRnChildAt(index)
        }
        RemoveChildViewAt { parent, index ->
          parent.removeRnChildAt(index)
        }
        RemoveChildView<View> { parent, child ->
          parent.removeRnChild(child)
        }
      }
    }
  }
}
