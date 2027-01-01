package expo.modules.linklayout

import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

class LinkChannelModule : Module() {
  private fun cipher(mode: Int, key: ByteArray, iv: ByteArray) =
    Cipher.getInstance("ChaCha20/Poly1305/NoPadding").apply {
      init(mode, SecretKeySpec(key, "ChaCha20"), IvParameterSpec(iv))
    }

  override fun definition() = ModuleDefinition {
    Name("LinkChannel")
    val flags = Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP
    Function("seal") { key: ByteArray, iv: ByteArray, text: String ->
      Base64.encodeToString(cipher(Cipher.ENCRYPT_MODE, key, iv).doFinal(text.toByteArray(Charsets.UTF_8)), flags)
    }
    Function("open") { key: ByteArray, iv: ByteArray, frame: String ->
      val bytes = Base64.decode(frame, flags)
      String(cipher(Cipher.DECRYPT_MODE, key, iv).doFinal(bytes), Charsets.UTF_8)
    }
  }
}
