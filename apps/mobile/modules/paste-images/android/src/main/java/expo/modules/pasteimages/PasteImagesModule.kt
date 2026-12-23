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
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.Collections
import java.util.UUID
import java.util.WeakHashMap
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import kotlinx.coroutines.CompletableDeferred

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
  private val copies = ConcurrentHashMap<String, CompletableDeferred<String?>>()
  private val held = Collections.synchronizedSet(mutableSetOf<ContentInfoCompat>())
  private val reader = Executors.newSingleThreadExecutor()

  override fun definition() = ModuleDefinition {
    Name("PasteImages")

    Events("onPasteImages")

    AsyncFunction("watch") { field: Int ->
      val view = appContext.findView<EditText>(field) ?: return@AsyncFunction
      if (!watched.add(view)) return@AsyncFunction
      ViewCompat.setOnReceiveContentListener(view, arrayOf("image/*")) { target, payload ->
        receive(target.id, payload)
      }
      // The keyboard was told what the field takes when it opened: tell it again.
      if (view.isFocused) {
        val keyboard = view.context.getSystemService(Context.INPUT_METHOD_SERVICE)
        (keyboard as InputMethodManager).restartInput(view)
      }
    }.runOnQueue(Queues.MAIN)

    /** Resolves once a pasted image's file is written: null, or why it could not be. */
    AsyncFunction("copied") Coroutine { uri: String ->
      try {
        copies[uri]?.await()
      } finally {
        copies.remove(uri)
      }
    }

    OnDestroy { reader.shutdown() }
  }

  /** Takes the images out of what was pasted; what it returns is left to the field. */
  private fun receive(field: Int, payload: ContentInfoCompat): ContentInfoCompat? {
    val resolver = context.contentResolver
    val description = payload.clip.description
    val parts = payload.partition { item -> item.uri?.let { imageType(resolver, it, description) } != null }
    val pasted: ContentInfoCompat = parts.first ?: return parts.second
    val folder = File(context.cacheDir, "pasted")
    val clip = pasted.clip
    // One past what a message holds, so the composer still says that is too many.
    val images = (0 until minOf(clip.itemCount, MAX_IMAGES + 1)).map { index ->
      val from = clip.getItemAt(index).uri
      val type = imageType(resolver, from, description) ?: "image/png"
      PastedImage(from, carriedType(type), redraw = type !in EXTENSIONS, folder)
    }
    images.forEach { copies[it.uri] = it.failure }
    // Said before they are copied, so the composer holds its Send for them.
    sendEvent(
      "onPasteImages",
      mapOf(
        "field" to field,
        "images" to images.map { mapOf("uri" to it.uri, "name" to it.name, "mimeType" to it.type) },
      ),
    )
    // The keyboard's leave to read its image lasts only as long as the payload does.
    held.add(pasted)
    reader.execute {
      folder.listFiles()?.forEach {
        if (it.lastModified() < System.currentTimeMillis() - KEPT_MS) it.delete()
      }
      images.forEach { it.failure.complete(copy(resolver, it)) }
      held.remove(pasted)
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

  /** The type an image is attached as: its own when a message can carry it. */
  private fun carriedType(type: String): String =
    when (type) {
      in EXTENSIONS -> type
      "image/gif" -> "image/png"
      else -> "image/jpeg"
    }

  /** Writes one image to its file; what went wrong, or null when it is there. */
  private fun copy(resolver: ContentResolver, image: PastedImage): String? {
    val failure =
      try {
        image.file.parentFile?.mkdirs()
        if (image.redraw) redraw(resolver, image) else copyBytes(resolver, image)
      } catch (_: Exception) {
        UNREADABLE
      } catch (_: OutOfMemoryError) {
        TOO_LARGE
      }
    if (failure != null) image.file.delete()
    return failure
  }

  private fun copyBytes(resolver: ContentResolver, image: PastedImage): String? {
    val input = resolver.openInputStream(image.from) ?: return UNREADABLE
    input.use { from ->
      image.file.outputStream().use { to ->
        val buffer = ByteArray(64 * 1024)
        var total = 0L
        while (true) {
          val count = from.read(buffer)
          if (count < 0) return null
          total += count
          if (total > MAX_BYTES) return TOO_LARGE
          to.write(buffer, 0, count)
        }
      }
    }
  }

  /** An image no message carries as it is (a GIF, a HEIC), drawn again as one that can be. */
  private fun redraw(resolver: ContentResolver, image: PastedImage): String? {
    val bitmap = decode(resolver, image.from) ?: return UNREADABLE
    val png = image.type == "image/png"
    val format = if (png) Bitmap.CompressFormat.PNG else Bitmap.CompressFormat.JPEG
    val written = image.file.outputStream().use { bitmap.compress(format, 80, it) }
    return if (written) null else UNREADABLE
  }

  private fun decode(resolver: ContentResolver, uri: Uri): Bitmap? {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      return ImageDecoder.decodeBitmap(ImageDecoder.createSource(resolver, uri)) { decoder, info, _ ->
        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        val side = maxOf(info.size.width, info.size.height)
        if (side > MAX_SIDE) decoder.setTargetSampleSize((side + MAX_SIDE - 1) / MAX_SIDE)
      }
    }
    return resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it) }
  }

  /** An image on its way from `from` to a file of the app's own. */
  private class PastedImage(val from: Uri, val type: String, val redraw: Boolean, folder: File) {
    private val extension = EXTENSIONS.getValue(type)
    val file = File(folder, "${UUID.randomUUID()}.$extension")
    val uri = Uri.fromFile(file).toString()
    val name = "Pasted image.$extension"
    val failure = CompletableDeferred<String?>()
  }

  private companion object {
    /** The types a message carries (`ACCEPTED_IMAGE_TYPES`). */
    val EXTENSIONS = mapOf("image/png" to "png", "image/jpeg" to "jpg", "image/webp" to "webp")
    /** The composer's own limits (`MAX_IMAGE_ATTACHMENTS`, `MAX_IMAGE_BYTES`). */
    const val MAX_IMAGES = 4
    const val MAX_BYTES = 10L * 1024 * 1024
    /** The longest side of an image drawn again. */
    const val MAX_SIDE = 4096
    /** How long a pasted file stays: past any draft still showing it. */
    const val KEPT_MS = 24L * 60 * 60 * 1000
    const val UNREADABLE = "The app it came from did not hand it over."
    const val TOO_LARGE = "It is larger than 10 MB."
  }
}
