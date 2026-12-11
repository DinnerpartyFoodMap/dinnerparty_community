package cc.dinnerparty.foodmap;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.hardware.GeomagneticField;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.location.Location;
import android.location.LocationManager;
import android.os.Build;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.Display;
import android.view.Surface;
import android.view.WindowManager;

import androidx.core.content.ContextCompat;
import androidx.core.location.LocationListenerCompat;
import androidx.core.location.LocationManagerCompat;
import androidx.core.location.LocationRequestCompat;

import com.amap.api.location.AMapLocation;
import com.amap.api.location.AMapLocationClient;
import com.amap.api.location.AMapLocationClientOption;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * 高德定位 SDK（替代 Android 上的 @capacitor/geolocation）。
 * 国内返回 GCJ-02，境外返回 WGS-84，coordType 标明坐标系，由 platform/geolocation.js 统一成 GCJ-02。
 * checkPermissions / requestPermissions 来自 Capacitor 基类，别名与 @capacitor/geolocation 相同。
 * Key 来自 AndroidManifest 的 com.amap.api.v2.apikey（构建时注入 AMAP_ANDROID_KEY，绑定包名与签名 SHA1）。
 *
 * getCurrentPosition：单次定位。高德失败时（如手机上报境外运营商时高德境外接口返回 403、网络或 Key 问题）
 *   在剩余时间内改用系统定位，结果为 WGS-84。
 *   传 maxAccuracy（米）时改为“取到够准的新位置为止”（打卡用，2026-12-11）：这次请求自己开一个高德连续定位
 *   （每秒一次、不用缓存），第一次高德失败起同时用系统连续定位；返回第一个精度不差于 maxAccuracy 的位置，
 *   timestamp 记为收到的时刻（系统定位减去它自己的位置年龄），不用高德或 GPS 自带的时间，避开旧缓存时间和
 *   GPS 时间与系统时钟的偏差；高德缓存类结果和超过 maxAge（毫秒，默认 10 秒）的系统位置不用。
 *   到期时收到过位置但都不够准，报 INACCURATE（data.accuracy 为最好的一次，不知道时不带）；一个都没有时报
 *   高德的失败原因或 TIMEOUT。与地图的持续定位（startWatch）互不影响。
 * startWatch({ interval }) / stopWatch()：地图定位开关打开时的持续定位（2026-11-30），位置用事件 locationUpdate 回传
 *   （字段同 getCurrentPosition），出错用 locationError（{ code }：AMAP_* 为暂时错误，插件继续；PERMISSION_DENIED /
 *   SERVICES_DISABLED 时插件已停止）。高德连续失败两次起同时用系统定位，高德降到 30 秒试一次，成功后切回。
 * startHeading() / stopHeading()：手机朝向（旋转矢量传感器），事件 heading { heading, accuracy }：heading 为屏幕上方
 *   离真北的顺时针角度（已按屏幕旋转与磁偏角换算），accuracy 为误差角（度）；没有这个传感器时 startHeading 返回
 *   { available: false }，不发事件。
 * Activity 进入后台时两者都暂停，回到前台再继续（回前台时权限已收回或系统定位已关，发 locationError 并停止）；
 * 网页层切后台时也会自己停掉，两边都可重复调用。
 */
@CapacitorPlugin(
    name = "AMapLocation",
    permissions = {
        @Permission(alias = "location", strings = { Manifest.permission.ACCESS_FINE_LOCATION }),
        @Permission(alias = "coarseLocation", strings = { Manifest.permission.ACCESS_COARSE_LOCATION })
    }
)
public class AMapLocationPlugin extends Plugin {

    private static final int DEFAULT_TIMEOUT_MS = 10000;
    private static final int MIN_TIMEOUT_MS = 1000;
    // getCurrentPosition 传 maxAccuracy 时：连续取点的间隔、系统位置默认可用的最大年龄
    private static final int PRECISE_INTERVAL_MS = 1000;
    private static final int DEFAULT_PRECISE_MAX_AGE_MS = 10000;
    // 系统定位兜底同时请求这些提供方，先到的结果为准；fused 为 Android 12+ 系统自带的融合定位（不依赖 Google Play 服务）
    private static final String[] SYSTEM_PROVIDERS = { "fused", LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER };

    private static final int DEFAULT_WATCH_INTERVAL_MS = 2000;
    private static final int MIN_WATCH_INTERVAL_MS = 1000;
    // 持续定位：高德连续失败这么多次起同时用系统定位，高德改为这个间隔继续试，成功后切回
    private static final int WATCH_FAILURES_BEFORE_FALLBACK = 2;
    private static final int WATCH_PROBE_INTERVAL_MS = 30000;
    // 手机朝向：变化小于这个角度、或距上次不到这么久不回传
    private static final float HEADING_MIN_CHANGE_DEG = 2f;
    private static final long HEADING_MIN_INTERVAL_MS = 66;

    // SDK 回调、系统定位回调、传感器、超时与销毁都在主线程处理，状态无需加锁
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Set<Request> active = new HashSet<>();
    private boolean privacyDeclared = false;
    private Watch watch;
    private Compass compass;
    // Activity 在后台（handleOnPause 到 handleOnResume 之间）
    private boolean paused = false;
    // 最近一次位置的磁偏角（度，东偏为正），朝向由磁北换成真北；还没有位置时为 0
    private float declination = 0f;
    private boolean declinationKnown = false;

    @PluginMethod
    public void getCurrentPosition(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED
            && getPermissionState("coarseLocation") != PermissionState.GRANTED) {
            call.reject("Location permission was denied", "PERMISSION_DENIED");
            return;
        }
        LocationManager manager = locationManager();
        if (manager != null && !LocationManagerCompat.isLocationEnabled(manager)) {
            call.reject("Location services are not enabled", "SERVICES_DISABLED");
            return;
        }
        int timeout = Math.max(MIN_TIMEOUT_MS, call.getInt("timeout", DEFAULT_TIMEOUT_MS));
        Double maxAccuracy = call.getDouble("maxAccuracy");
        int maxAge = Math.max(0, call.getInt("maxAge", DEFAULT_PRECISE_MAX_AGE_MS));
        Double precise = maxAccuracy != null && maxAccuracy > 0 && !maxAccuracy.isInfinite() ? maxAccuracy : null;
        main.post(() -> start(call, timeout, precise, maxAge));
    }

    private void start(PluginCall call, int timeout, Double maxAccuracy, int maxAge) {
        Request request = new Request(call, maxAccuracy, maxAge);
        active.add(request);
        main.postDelayed(request.timeoutTask, timeout);

        Context context = getContext().getApplicationContext();
        try {
            declarePrivacy(context);
            request.client = new AMapLocationClient(context);
        } catch (Exception e) {
            request.fail("AMap location client failed to start: " + e.getMessage(), "AMAP_INIT", null);
            return;
        }

        AMapLocationClientOption option = new AMapLocationClientOption();
        // 只有模糊权限时 SDK 自己降级为模糊定位；低功耗模式在模糊权限下会直接报错 20
        option.setLocationMode(AMapLocationClientOption.AMapLocationMode.Hight_Accuracy);
        if (request.precise()) {
            // 连续定位到取到够准的位置为止；不用缓存，免得一直拿到之前的旧位置
            option.setOnceLocation(false);
            option.setInterval(PRECISE_INTERVAL_MS);
            option.setLocationCacheEnable(false);
        } else {
            // 单次定位并等待 WiFi 刷新，取约 3 秒内最准的一次，而不是立刻返回首个粗略结果
            option.setOnceLocation(true);
            option.setOnceLocationLatest(true);
        }
        option.setNeedAddress(false);
        option.setHttpTimeOut(timeout);

        request.client.setLocationOption(option);
        request.client.setLocationListener(request::onAmapLocation);
        request.client.startLocation();
    }

    // 业务代码（含定位）只在用户同意隐私政策后加载，到这里时政策已展示并获同意。
    private void declarePrivacy(Context context) {
        if (privacyDeclared) return;
        AMapLocationClient.updatePrivacyShow(context, true, true);
        AMapLocationClient.updatePrivacyAgree(context, true);
        privacyDeclared = true;
    }

    private boolean hasLocationPermission() {
        return getPermissionState("location") == PermissionState.GRANTED
            || getPermissionState("coarseLocation") == PermissionState.GRANTED;
    }

    private boolean locationServicesEnabled() {
        LocationManager manager = locationManager();
        return manager == null || LocationManagerCompat.isLocationEnabled(manager);
    }

    // ---- 持续定位 ----

    @PluginMethod
    public void startWatch(PluginCall call) {
        if (!hasLocationPermission()) {
            call.reject("Location permission was denied", "PERMISSION_DENIED");
            return;
        }
        if (!locationServicesEnabled()) {
            call.reject("Location services are not enabled", "SERVICES_DISABLED");
            return;
        }
        int interval = Math.max(MIN_WATCH_INTERVAL_MS, call.getInt("interval", DEFAULT_WATCH_INTERVAL_MS));
        main.post(() -> {
            if (watch != null) watch.stop();
            watch = new Watch(interval);
            if (!paused) watch.start();
            call.resolve();
        });
    }

    @PluginMethod
    public void stopWatch(PluginCall call) {
        main.post(() -> {
            if (watch != null) {
                watch.stop();
                watch = null;
            }
            call.resolve();
        });
    }

    // ---- 手机朝向 ----

    @PluginMethod
    public void startHeading(PluginCall call) {
        main.post(() -> {
            if (compass == null) compass = new Compass();
            JSObject result = new JSObject();
            result.put("available", compass.available());
            if (!compass.available()) {
                compass = null;
            } else if (!paused) {
                compass.start();
            }
            call.resolve(result);
        });
    }

    @PluginMethod
    public void stopHeading(PluginCall call) {
        main.post(() -> {
            if (compass != null) {
                compass.stop();
                compass = null;
            }
            call.resolve();
        });
    }

    @Override
    protected void handleOnPause() {
        paused = true;
        if (watch != null) watch.stop();
        if (compass != null) compass.stop();
    }

    @Override
    protected void handleOnResume() {
        paused = false;
        if (watch != null) {
            String code = !hasLocationPermission() ? "PERMISSION_DENIED" : (!locationServicesEnabled() ? "SERVICES_DISABLED" : null);
            if (code != null) {
                watch = null;
                JSObject error = new JSObject();
                error.put("code", code);
                error.put("message", "PERMISSION_DENIED".equals(code) ? "Location permission was denied" : "Location services are not enabled");
                notifyListeners("locationError", error);
            } else {
                watch.start();
            }
        }
        if (compass != null) compass.start();
    }

    @Override
    protected void handleOnDestroy() {
        for (Request request : new HashSet<>(active)) {
            request.finish();
            request.call.reject("Location request cancelled", "ABORTED");
        }
        if (watch != null) {
            watch.stop();
            watch = null;
        }
        if (compass != null) {
            compass.stop();
            compass = null;
        }
    }

    private LocationManager locationManager() {
        return (LocationManager) getContext().getSystemService(Context.LOCATION_SERVICE);
    }

    // 第一个位置时算一次磁偏角（同一城市内几乎不变，GeomagneticField 计算不算便宜）
    private void noteLocationForDeclination(Location location) {
        if (declinationKnown) return;
        try {
            GeomagneticField field = new GeomagneticField((float) location.getLatitude(), (float) location.getLongitude(),
                location.hasAltitude() ? (float) location.getAltitude() : 0f, System.currentTimeMillis());
            declination = field.getDeclination();
            declinationKnown = true;
        } catch (RuntimeException e) {
            // 算不出就按磁北
        }
    }

    // 系统定位兜底的提供方：fused / gps（需要精确权限）/ network 中可用的
    private List<String> fallbackProviders(LocationManager manager) {
        List<String> providers = new ArrayList<>();
        if (manager == null) return providers;
        boolean precise = getPermissionState("location") == PermissionState.GRANTED;
        List<String> available = manager.getAllProviders();
        for (String provider : SYSTEM_PROVIDERS) {
            if (LocationManager.GPS_PROVIDER.equals(provider) && !precise) continue;
            if (available.contains(provider) && manager.isProviderEnabled(provider)) providers.add(provider);
        }
        return providers;
    }

    /** 持续定位：高德连续定位，失败多次时同时用系统定位（WGS-84），高德恢复后停掉系统定位 */
    private final class Watch {
        final int interval;
        AMapLocationClient client;
        int clientInterval;
        LocationListenerCompat systemListener;
        boolean running = false;
        int failures = 0;

        Watch(int interval) {
            this.interval = interval;
        }

        void start() {
            if (running) return;
            running = true;
            failures = 0;
            startAmap(interval);
        }

        void stop() {
            running = false;
            stopFallback();
            releaseAmap();
        }

        void startAmap(int every) {
            releaseAmap();
            if (!running) return;
            Context context = getContext().getApplicationContext();
            AMapLocationClient started;
            try {
                declarePrivacy(context);
                started = new AMapLocationClient(context);
            } catch (Exception e) {
                Logger.warn(getLogTag(), "AMap location client failed to start: " + e.getMessage());
                startFallback();
                return;
            }
            AMapLocationClientOption option = new AMapLocationClientOption();
            // 只有模糊权限时 SDK 自己降级为模糊定位；低功耗模式在模糊权限下会直接报错 20
            option.setLocationMode(AMapLocationClientOption.AMapLocationMode.Hight_Accuracy);
            option.setOnceLocation(false);
            option.setInterval(every);
            option.setNeedAddress(false);
            client = started;
            clientInterval = every;
            client.setLocationOption(option);
            client.setLocationListener(this::onAmapLocation);
            client.startLocation();
        }

        void releaseAmap() {
            if (client == null) return;
            AMapLocationClient released = client;
            client = null;
            // 不在 SDK 自己的回调栈里销毁客户端
            main.post(() -> {
                released.stopLocation();
                released.onDestroy();
            });
        }

        void onAmapLocation(AMapLocation location) {
            if (!running || client == null) return;
            // 没有结果按 8（与单次定位相同）处理
            int code = location == null ? 8 : location.getErrorCode();
            if (code == AMapLocation.LOCATION_SUCCESS) {
                failures = 0;
                // 高德恢复：停掉系统定位，间隔改回正常
                if (systemListener != null) {
                    stopFallback();
                    main.post(() -> { if (running && watch == this) startAmap(interval); });
                }
                noteLocationForDeclination(location);
                JSObject result = position(location, location.getCoordType());
                result.put("locationType", location.getLocationType());
                notifyListeners("locationUpdate", result);
                return;
            }
            if (code == AMapLocation.ERROR_CODE_FAILURE_LOCATION_PERMISSION) {
                stop();
                if (watch == this) watch = null;
                JSObject error = new JSObject();
                error.put("code", "PERMISSION_DENIED");
                error.put("message", location == null ? "Location permission was denied" : location.getErrorInfo());
                notifyListeners("locationError", error);
                return;
            }
            failures += 1;
            JSObject error = new JSObject();
            error.put("code", "AMAP_" + code);
            error.put("message", location == null ? "AMap returned no location" : location.getErrorInfo());
            error.put("amapCode", code);
            notifyListeners("locationError", error);
            if (systemListener == null && failures >= WATCH_FAILURES_BEFORE_FALLBACK) {
                startFallback();
                if (systemListener != null && clientInterval != WATCH_PROBE_INTERVAL_MS) {
                    main.post(() -> { if (running && watch == this) startAmap(WATCH_PROBE_INTERVAL_MS); });
                }
            }
        }

        @SuppressLint("MissingPermission")
        void startFallback() {
            if (systemListener != null || !running) return;
            LocationManager manager = locationManager();
            List<String> providers = fallbackProviders(manager);
            if (providers.isEmpty()) return;
            Logger.warn(getLogTag(), "AMap watch keeps failing, adding system location " + providers);
            LocationListenerCompat listener = (location) -> {
                if (!running || systemListener == null) return;
                noteLocationForDeclination(location);
                JSObject result = position(location, AMapLocation.COORD_TYPE_WGS84);
                result.put("provider", location.getProvider());
                notifyListeners("locationUpdate", result);
            };
            systemListener = listener;
            LocationRequestCompat request = new LocationRequestCompat.Builder(interval)
                .setMinUpdateIntervalMillis(interval)
                .build();
            for (String provider : providers) {
                try {
                    LocationManagerCompat.requestLocationUpdates(manager, provider, request,
                        ContextCompat.getMainExecutor(getContext()), listener);
                } catch (RuntimeException e) {
                    // 个别提供方在旧系统上不可用或需要额外权限，跳过
                }
            }
        }

        void stopFallback() {
            if (systemListener == null) return;
            LocationManager manager = locationManager();
            if (manager != null) {
                try {
                    LocationManagerCompat.removeUpdates(manager, systemListener);
                } catch (RuntimeException e) {
                    // ignore
                }
            }
            systemListener = null;
        }
    }

    /**
     * 手机朝向：旋转矢量传感器（磁力计 + 加速度计 + 陀螺仪融合）。屏幕上方与机背方向在水平面上的投影相加：
     * 平放时屏幕上方水平、机背朝下，竖起时屏幕上方朝上、机背水平，两者指向同一个水平方向，
     * 所以平放、斜拿、竖着拿都有稳定的朝向（只用屏幕上方在竖着拿时会乱跳）。
     */
    private final class Compass implements SensorEventListener {
        final SensorManager sensors;
        final Sensor rotation;
        final float[] vector = new float[4];
        final float[] matrix = new float[9];
        final float[] remapped = new float[9];
        boolean running = false;
        int sensorAccuracy = SensorManager.SENSOR_STATUS_ACCURACY_MEDIUM;
        float lastHeading = Float.NaN;
        double lastAccuracy = Double.NaN;
        long lastEmit = 0;

        Compass() {
            sensors = (SensorManager) getContext().getSystemService(Context.SENSOR_SERVICE);
            rotation = sensors == null ? null : sensors.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR);
        }

        boolean available() {
            return rotation != null;
        }

        void start() {
            if (running || rotation == null) return;
            running = true;
            lastHeading = Float.NaN;
            sensors.registerListener(this, rotation, SensorManager.SENSOR_DELAY_UI, main);
        }

        void stop() {
            if (!running) return;
            running = false;
            sensors.unregisterListener(this);
        }

        @Override
        public void onAccuracyChanged(Sensor sensor, int accuracy) {
            sensorAccuracy = accuracy;
        }

        @Override
        public void onSensorChanged(SensorEvent event) {
            if (!running || event.values.length < 3) return;
            // 个别机型的旋转矢量多于 4 个值时 getRotationMatrixFromVector 会抛错，只取前 4 个
            int count = Math.min(4, event.values.length);
            System.arraycopy(event.values, 0, vector, 0, count);
            SensorManager.getRotationMatrixFromVector(matrix, count == 4 ? vector : java.util.Arrays.copyOf(vector, 3));
            int axisX;
            int axisY;
            switch (displayRotation()) {
                case Surface.ROTATION_90:
                    axisX = SensorManager.AXIS_Y;
                    axisY = SensorManager.AXIS_MINUS_X;
                    break;
                case Surface.ROTATION_180:
                    axisX = SensorManager.AXIS_MINUS_X;
                    axisY = SensorManager.AXIS_MINUS_Y;
                    break;
                case Surface.ROTATION_270:
                    axisX = SensorManager.AXIS_MINUS_Y;
                    axisY = SensorManager.AXIS_X;
                    break;
                default:
                    axisX = SensorManager.AXIS_X;
                    axisY = SensorManager.AXIS_Y;
            }
            SensorManager.remapCoordinateSystem(matrix, axisX, axisY, remapped);
            // 世界坐标：x 东、y 北（磁北）。第 2 列是屏幕上方，第 3 列取反是机背方向
            float east = remapped[1] - remapped[2];
            float north = remapped[4] - remapped[5];
            if (Math.hypot(east, north) < 0.1) return;
            float heading = (float) Math.toDegrees(Math.atan2(east, north)) + declination;
            heading = ((heading % 360f) + 360f) % 360f;
            // 误差角：优先用传感器给的估计值（第 5 个值，弧度，-1 表示没有）；否则按精度等级估一个。
            // 「不可靠」（需要画 8 字校准）时仍显示，只是光束最宽
            double accuracy;
            if (event.values.length > 4 && event.values[4] >= 0) {
                accuracy = Math.toDegrees(event.values[4]);
            } else if (sensorAccuracy == SensorManager.SENSOR_STATUS_ACCURACY_HIGH) {
                accuracy = 10;
            } else if (sensorAccuracy == SensorManager.SENSOR_STATUS_ACCURACY_MEDIUM) {
                accuracy = 20;
            } else {
                accuracy = 35;
            }
            accuracy = Math.round(accuracy);
            long now = SystemClock.elapsedRealtime();
            if (!Float.isNaN(lastHeading)) {
                float delta = Math.abs(((heading - lastHeading + 540f) % 360f) - 180f);
                if (now - lastEmit < HEADING_MIN_INTERVAL_MS) return;
                if (delta < HEADING_MIN_CHANGE_DEG && accuracy == lastAccuracy) return;
            }
            lastHeading = heading;
            lastAccuracy = accuracy;
            lastEmit = now;
            JSObject result = new JSObject();
            result.put("heading", (double) heading);
            result.put("accuracy", accuracy);
            notifyListeners("heading", result);
        }

        int displayRotation() {
            try {
                Activity activity = getActivity();
                Display display;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    display = activity != null ? activity.getDisplay() : null;
                } else {
                    WindowManager windows = (WindowManager) getContext().getSystemService(Context.WINDOW_SERVICE);
                    display = windows == null ? null : windows.getDefaultDisplay();
                }
                return display == null ? Surface.ROTATION_0 : display.getRotation();
            } catch (RuntimeException e) {
                return Surface.ROTATION_0;
            }
        }
    }

    private static JSObject position(Location location, String coordType) {
        JSObject result = new JSObject();
        result.put("longitude", location.getLongitude());
        result.put("latitude", location.getLatitude());
        if (location.hasAccuracy()) result.put("accuracy", location.getAccuracy());
        result.put("coordType", coordType);
        result.put("timestamp", location.getTime());
        return result;
    }

    private final class Request {
        final PluginCall call;
        final Runnable timeoutTask = this::onTimeout;
        AMapLocationClient client;
        CancellationSignal fallback;
        int pendingProviders = 0;
        boolean done = false;
        // 高德的失败原因：系统定位也拿不到位置时原样返回
        String failMessage;
        String failCode;
        JSObject failData;
        // 取到够准为止（maxAccuracy 不为 null）：要求的精度、系统位置可用的最大年龄、系统连续定位、
        // 收到 / 丢掉的位置数和最好的精度（NaN 为还不知道）
        final Double maxAccuracy;
        final long maxAgeMs;
        LocationListenerCompat systemListener;
        int received = 0;
        int skipped = 0;
        float bestAccuracy = Float.NaN;

        Request(PluginCall call, Double maxAccuracy, int maxAgeMs) {
            this.call = call;
            this.maxAccuracy = maxAccuracy;
            this.maxAgeMs = maxAgeMs;
        }

        boolean precise() {
            return maxAccuracy != null;
        }

        void onAmapLocation(AMapLocation location) {
            if (done || client == null) return;
            if (precise()) {
                onPreciseAmapLocation(location);
                return;
            }
            releaseClient();
            if (location == null) {
                fail("AMap returned no location", "AMAP_8", null);
                return;
            }
            int code = location.getErrorCode();
            if (code == AMapLocation.LOCATION_SUCCESS) {
                JSObject result = position(location, location.getCoordType());
                result.put("locationType", location.getLocationType());
                resolve(result);
                return;
            }
            JSObject data = new JSObject();
            data.put("amapCode", code);
            data.put("detail", location.getLocationDetail());
            fail(location.getErrorInfo(), "AMAP_" + code, data);
        }

        void onPreciseAmapLocation(AMapLocation location) {
            int code = location == null ? 8 : location.getErrorCode();
            if (code != AMapLocation.LOCATION_SUCCESS) {
                JSObject data = new JSObject();
                data.put("amapCode", code);
                if (location != null) data.put("detail", location.getLocationDetail());
                fail(location == null ? "AMap returned no location" : location.getErrorInfo(), "AMAP_" + code, data);
                return;
            }
            int type = location.getLocationType();
            if (type == AMapLocation.LOCATION_TYPE_FIX_CACHE || type == AMapLocation.LOCATION_TYPE_LAST_LOCATION_CACHE) {
                skipped++;
                return;
            }
            // 这次请求自己开的连续定位刚给出的结果（含“位置没变”的 SAME_REQ）：时间记为收到的时刻
            offerPrecise(location, location.getCoordType(), System.currentTimeMillis(), type, null);
        }

        void onPreciseSystemLocation(Location location) {
            if (done || location == null) return;
            long ageMs = Math.max(0L, (SystemClock.elapsedRealtimeNanos() - location.getElapsedRealtimeNanos()) / 1_000_000L);
            if (ageMs > maxAgeMs) {
                skipped++;
                return;
            }
            offerPrecise(location, AMapLocation.COORD_TYPE_WGS84, System.currentTimeMillis() - ageMs, null, location.getProvider());
        }

        void offerPrecise(Location location, String coordType, long timestamp, Integer locationType, String provider) {
            received++;
            float accuracy = location.hasAccuracy() && location.getAccuracy() > 0 ? location.getAccuracy() : Float.NaN;
            if (!Float.isNaN(accuracy) && accuracy <= maxAccuracy) {
                JSObject result = position(location, coordType);
                result.put("timestamp", timestamp);
                if (locationType != null) result.put("locationType", locationType);
                if (provider != null) result.put("provider", provider);
                resolve(result);
                return;
            }
            if (!Float.isNaN(accuracy) && (Float.isNaN(bestAccuracy) || accuracy < bestAccuracy)) bestAccuracy = accuracy;
        }

        // 缺少权限时系统定位同样拿不到，直接返回；其余高德错误先尝试系统定位。
        // 取到够准为止时高德继续重试、同时加上系统连续定位；高德没起来又没有系统定位可用时也直接返回
        void fail(String message, String code, JSObject data) {
            failMessage = message;
            failCode = code;
            failData = data;
            boolean permission = ("AMAP_" + AMapLocation.ERROR_CODE_FAILURE_LOCATION_PERMISSION).equals(code);
            if (precise()) {
                if (permission || (!startPreciseFallback() && client == null)) rejectWithAmapFailure();
                return;
            }
            if (permission || !startFallback()) {
                rejectWithAmapFailure();
            }
        }

        @SuppressLint("MissingPermission")
        boolean startPreciseFallback() {
            if (systemListener != null) return true;
            LocationManager manager = locationManager();
            List<String> providers = fallbackProviders(manager);
            if (providers.isEmpty()) return false;
            Logger.warn(getLogTag(), "AMap precise location failed (" + failCode + "), adding system location " + providers + ": " + failMessage);
            LocationListenerCompat listener = this::onPreciseSystemLocation;
            LocationRequestCompat updates = new LocationRequestCompat.Builder(PRECISE_INTERVAL_MS)
                .setMinUpdateIntervalMillis(PRECISE_INTERVAL_MS)
                .build();
            boolean started = false;
            for (String provider : providers) {
                try {
                    LocationManagerCompat.requestLocationUpdates(manager, provider, updates,
                        ContextCompat.getMainExecutor(getContext()), listener);
                    started = true;
                } catch (RuntimeException e) {
                    // 个别提供方在旧系统上不可用或需要额外权限，跳过
                }
            }
            if (started) systemListener = listener;
            return started;
        }

        boolean startFallback() {
            LocationManager manager = locationManager();
            List<String> providers = fallbackProviders(manager);
            if (providers.isEmpty()) return false;
            Logger.warn(getLogTag(), "AMap location failed (" + failCode + "), falling back to system location " + providers + ": " + failMessage);
            fallback = new CancellationSignal();
            pendingProviders = providers.size();
            for (String provider : providers) {
                if (done) break;
                try {
                    LocationManagerCompat.getCurrentLocation(manager, provider, fallback,
                        ContextCompat.getMainExecutor(getContext()), this::onSystemLocation);
                } catch (RuntimeException e) {
                    // 个别提供方在旧系统上不支持单次请求或需要额外权限，按无结果处理
                    onSystemLocation(null);
                }
            }
            return true;
        }

        void onSystemLocation(Location location) {
            if (done) return;
            if (location != null) {
                JSObject result = position(location, AMapLocation.COORD_TYPE_WGS84);
                result.put("provider", location.getProvider());
                resolve(result);
                return;
            }
            if (--pendingProviders == 0) rejectWithAmapFailure();
        }

        void onTimeout() {
            if (done) return;
            if (precise()) {
                Logger.info(getLogTag(), "Precise location timed out: received " + received + ", skipped " + skipped
                    + ", best accuracy " + bestAccuracy + ", required " + maxAccuracy + ", AMap failure " + failCode);
                if (received > 0) {
                    JSObject data = new JSObject();
                    if (!Float.isNaN(bestAccuracy)) data.put("accuracy", bestAccuracy);
                    data.put("required", maxAccuracy);
                    finish();
                    call.reject("Location is not accurate enough", "INACCURATE", data);
                    return;
                }
                if (failCode != null) {
                    rejectWithAmapFailure();
                    return;
                }
            }
            finish();
            call.reject("Location request timed out", "TIMEOUT");
        }

        void resolve(JSObject result) {
            finish();
            call.resolve(result);
        }

        void rejectWithAmapFailure() {
            finish();
            call.reject(failMessage, failCode, failData);
        }

        void finish() {
            done = true;
            active.remove(this);
            main.removeCallbacks(timeoutTask);
            if (fallback != null) fallback.cancel();
            if (systemListener != null) {
                LocationManager manager = locationManager();
                try {
                    if (manager != null) LocationManagerCompat.removeUpdates(manager, systemListener);
                } catch (RuntimeException e) {
                    // ignore
                }
                systemListener = null;
            }
            releaseClient();
        }

        void releaseClient() {
            if (client == null) return;
            AMapLocationClient released = client;
            client = null;
            // 不在 SDK 自己的回调栈里销毁客户端
            main.post(() -> {
                released.stopLocation();
                released.onDestroy();
            });
        }
    }
}
