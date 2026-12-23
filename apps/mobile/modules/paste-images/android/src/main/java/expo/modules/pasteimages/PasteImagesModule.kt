package expo.modules.pasteimages

import android.content.ClipDescription
import android.content.ContentResolver
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.net.Uri
import android.os.Build
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import androidx.core.view.ContentInfoCompat
import androidx.core.view.ViewCompat
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.IOException
import java.util.Collections
import java.util.UUID
import java.util.WeakHashMap
import java.util.concurrent.Executors

/**
 * Images pasted into a text field, from the clipboard (the field's own Paste)
 * or from the keyboard (its clipboard strip). React Native's field keeps only
 * the text of what it is given; here the images are taken out first, and the
 * text goes on to the field as before.
 */
class PasteImagesModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private val watched = Collections.newSetFromMap(WeakHashMap<EditText, Boolean>())
  private val reader = Executors.newSingleThreadExecutor()

  override fun definition() = ModuleDefinition {
    Name("PasteImages")

    Events("onPasteImages")

    AsyncFunction("watch") { field: Int ->
      val view = appContext.findView<EditText>(field) ?: return@AsyncFunction
      if (!watched.add(view)) return@AsyncFunction
      ViewCompat.setOnReceiveContentListener(view, arrayOf("image/*")) { _, payload ->
        receive(field, payload)
      }
      // The keyboard was told what the field takes when it opened: tell it again.
      if (view.isFocused) {
        val keyboard = view.context.getSystemService(Context.INPUT_METHOD_SERVICE)
        (keyboard as InputMethodManager).restartInput(view)
      }
    }.runOnQueue(Queues.MAIN)

    OnDestroy { reader.shutdown() }
  }

  /** Takes the images out of what was pasted; what it returns is left to the field. */
  private fun receive(field: Int, payload: ContentInfoCompat): ContentInfoCompat? {
    val resolver = context.contentResolver
    val description = payload.clip.description
    val parts = payload.partition { item -> item.uri?.let { imageType(resolver, it, description) } != null }
    val images: ContentInfoCompat = parts.first ?: return parts.second
    val folder = File(context.cacheDir, "pasted")
    // Off the main thread. `images` is held until they are read: the keyboard's
    // leave to read its image lasts only as long as the payload does.
    reader.execute {
      val clip = images.clip
      val read = (0 until clip.itemCount).map { index ->
        val uri = clip.getItemAt(index).uri
        copy(resolver, uri, imageType(resolver, uri, description) ?: "image/png", folder)
      }
      sendEvent("onPasteImages", mapOf("field" to field, "images" to read))
    }
    return parts.second
  }

  /** The image type of what `uri` holds; null when it is no image. */
  private fun imageType(
    resolver: ContentResolver,
    uri: Uri,
    description: ClipDescription,
  ): String? {
    val type =
      try {
        resolver.getType(uri)
      } catch (_: Exception) {
        null
      }
    // An owner that does not say is taken at the clipboard's word.
    if (type == null || type == "image/*") {
      return description.filterMimeTypes("image/*")?.firstOrNull()
    }
    return type.takeIf { it.startsWith("image/") }
  }

  /**
   * One image as a file of ours: as it is when a message can carry its type,
   * otherwise (a GIF, a HEIC) drawn again as one it can. One that cannot be
   * read is passed on where it lies, and the composer says so.
   */
  private fun copy(
    resolver: ContentResolver,
    uri: Uri,
    type: String,
    folder: File,
  ): Map<String, String> {
    val id = UUID.randomUUID().toString()
    return try {
      folder.mkdirs()
      val extension = EXTENSIONS[type]
      if (extension != null) {
        val file = File(folder, "$id.$extension")
        val input = resolver.openInputStream(uri) ?: throw IOException("Nothing to read")
        input.use { from -> file.outputStream().use { from.copyTo(it) } }
        image(Uri.fromFile(file), extension, type)
      } else {
        val bitmap = decode(resolver, uri)
        val png = bitmap.hasAlpha()
        val file = File(folder, if (png) "$id.png" else "$id.jpg")
        file.outputStream().use {
          val format = if (png) Bitmap.CompressFormat.PNG else Bitmap.CompressFormat.JPEG
          if (!bitmap.compress(format, 80, it)) throw IOException("Not written")
        }
        image(Uri.fromFile(file), if (png) "png" else "jpg", if (png) "image/png" else "image/jpeg")
      }
    } catch (_: Exception) {
      image(uri, "png", "image/png")
    } catch (_: OutOfMemoryError) {
      image(uri, "png", "image/png")
    }
  }

  private fun decode(resolver: ContentResolver, uri: Uri): Bitmap {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      return ImageDecoder.decodeBitmap(ImageDecoder.createSource(resolver, uri)) { decoder, _, _ ->
        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
      }
    }
    return resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it) }
      ?: throw IOException("Not an image")
  }

  private fun image(uri: Uri, extension: String, type: String) =
    mapOf("uri" to uri.toString(), "name" to "Pasted image.$extension", "mimeType" to type)

  private companion object {
    /** The types a message carries (`ACCEPTED_IMAGE_TYPES`). */
    val EXTENSIONS = mapOf("image/png" to "png", "image/jpeg" to "jpg", "image/webp" to "webp")
  }
}
