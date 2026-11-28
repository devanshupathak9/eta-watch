package com.etawatch.service

import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.etawatch.data.AppPreferences
import java.util.concurrent.TimeUnit

class EtaWorker(
    private val context: Context,
    workerParams: WorkerParameters
) : CoroutineWorker(context, workerParams) {

    companion object {
        // Renamed with the com.etawatch -> com.etawatch package move. WorkManager
        // stores the worker's class name, so a job enqueued under the old name
        // can't be instantiated any more, and KEEP would leave it blocking
        // forever. schedule() and cancel() also clear the legacy name.
        private const val WORK_NAME = "eta_heartbeat_v2"
        private const val LEGACY_WORK_NAME = "eta_heartbeat"

        fun schedule(context: Context) {
            val request = PeriodicWorkRequestBuilder<EtaWorker>(15, TimeUnit.MINUTES)
                .build()

            val workManager = WorkManager.getInstance(context)
            workManager.cancelUniqueWork(LEGACY_WORK_NAME)
            workManager.enqueueUniquePeriodicWork(
                WORK_NAME,
                ExistingPeriodicWorkPolicy.KEEP,
                request
            )
        }

        fun cancel(context: Context) {
            val workManager = WorkManager.getInstance(context)
            workManager.cancelUniqueWork(WORK_NAME)
            workManager.cancelUniqueWork(LEGACY_WORK_NAME)
        }
    }

    override suspend fun doWork(): Result {
        val prefs = AppPreferences(context)

        if (!prefs.isTracking()) {
            return Result.success()
        }

        if (!isServiceRunning()) {
            val serviceIntent = Intent(context, EtaForegroundService::class.java).apply {
                action = EtaForegroundService.ACTION_RESUME
            }
            ContextCompat.startForegroundService(context, serviceIntent)
        }

        return Result.success()
    }

    private fun isServiceRunning(): Boolean {
        val activityManager =
            context.getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager

        @Suppress("DEPRECATION")
        val runningServices = activityManager.getRunningServices(Integer.MAX_VALUE)
        return runningServices.any { serviceInfo ->
            serviceInfo.service.className == EtaForegroundService::class.java.name
        }
    }
}
