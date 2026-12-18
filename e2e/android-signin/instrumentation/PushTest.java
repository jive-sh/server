package fixture.jive.notifications;
import android.app.Instrumentation;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import org.json.JSONArray;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import com.google.firebase.messaging.FirebaseMessagingService;
public class PushTest extends Instrumentation {
  Bundle options;
  public void onCreate(Bundle args){super.onCreate(args); options=args; start();}
  public static class TestService extends FirebaseMessagingService {
    public TestService(Context c){ super(); attachBaseContext(c); }
  }
  public void onStart() {
    Bundle results=new Bundle();
    try {
      Context context=getTargetContext().getApplicationContext();
      String data=new String(getContext().getAssets().open("payloads.json").readAllBytes(),StandardCharsets.UTF_8);
      JSONObject p=new JSONArray(data).getJSONObject(options.getInt("index",Integer.parseInt(options.getString("fixtureIndex","0"))));
      String id=p.getJSONObject("data").getString("requestId");
      Intent message=new Intent("com.google.android.c2dm.intent.RECEIVE");
      message.putExtra("google.message_id",id).putExtra("gcm.n.e","1").putExtra("gcm.n.title",p.getString("title")).putExtra("gcm.n.body",p.getString("body"))
        .putExtra("gcm.n.android_channel_id",p.getString("channelId")).putExtra("gcm.n.tag",id)
        .putExtra("title",p.getString("title")).putExtra("message",p.getString("body")).putExtra("body",p.getJSONObject("data").toString());
      new TestService(context).handleIntent(message);
      results.putString("fixtureId",id);
      finish(-1,results);
    } catch(Throwable failure) {results.putString("fixtureError",android.util.Log.getStackTraceString(failure));finish(0,results);}
  }
}
