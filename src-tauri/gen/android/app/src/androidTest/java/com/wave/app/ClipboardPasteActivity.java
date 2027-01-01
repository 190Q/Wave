package com.wave.app;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Bundle;
import android.widget.TextView;

public class ClipboardPasteActivity extends Activity {
  public static final String CLIPBOARD_RESULT = "com.wave.app.test.CLIPBOARD_RESULT";
  private boolean reported;

  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    setContentView(new TextView(this));
  }

  @Override
  public void onWindowFocusChanged(boolean hasFocus) {
    super.onWindowFocusChanged(hasFocus);
    if (!hasFocus || reported) return;
    reported = true;
    String result;
    try {
      ClipboardManager clipboard = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
      ClipData clip = clipboard.getPrimaryClip();
      Uri uri = clip.getItemAt(0).getUri();
      Bitmap image = BitmapFactory.decodeStream(getContentResolver().openInputStream(uri));
      result = clip.getDescription().getMimeType(0) + ":" + image.getWidth() + "x" + image.getHeight();
    } catch (Exception error) {
      result = "Error: " + error.getMessage();
    }
    sendBroadcast(new Intent(CLIPBOARD_RESULT).setPackage(getIntent().getStringExtra("target")).putExtra("result", result));
    finish();
  }
}
