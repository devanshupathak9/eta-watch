package com.etawatch.data

import com.google.gson.JsonParser
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.concurrent.TimeUnit

class InvalidApiKeyException : Exception("API key is invalid or not authorized")

private val INVALID_KEY_REASONS = setOf("API_KEY_INVALID", "API_KEY_EXPIRED", "API_KEY_SERVICE_BLOCKED")

/**
 * True when a Google API response means the key itself is bad. A restricted key
 * comes back as 403, but a deleted, mistyped or expired key comes back as 400 with
 * `error.details[].reason` set, so the body has to be checked too. Mirrors
 * `errorFrom()` in web/js/google.js.
 */
fun isInvalidApiKeyResponse(code: Int, body: String?): Boolean {
    if (code == 401 || code == 403) return true
    if (code != 400 || body == null) return false
    return try {
        val details = JsonParser.parseString(body).asJsonObject
            .getAsJsonObject("error")?.getAsJsonArray("details") ?: return false
        details.any { detail ->
            detail.isJsonObject && detail.asJsonObject.get("reason")?.asString in INVALID_KEY_REASONS
        }
    } catch (e: Exception) {
        false
    }
}

class DirectionsRepository {

    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    private val jsonMediaType = "application/json".toMediaType()
    private val routesUrl = "https://routes.googleapis.com/directions/v2:computeRoutes"

    suspend fun getEtaMinutes(
        originLat: Double,
        originLng: Double,
        destinationLat: Double,
        destinationLng: Double,
        apiKey: String
    ): Int? = withContext(Dispatchers.IO) {
        try {
            val body = """
                {
                  "origin": {"location": {"latLng": {"latitude": $originLat, "longitude": $originLng}}},
                  "destination": {"location": {"latLng": {"latitude": $destinationLat, "longitude": $destinationLng}}},
                  "travelMode": "DRIVE",
                  "routingPreference": "TRAFFIC_AWARE"
                }
            """.trimIndent()
            fetchEta(body, apiKey)
        } catch (e: InvalidApiKeyException) {
            throw e
        } catch (e: Exception) {
            null
        }
    }

    suspend fun getEtaMinutesByName(
        originLat: Double,
        originLng: Double,
        destinationName: String,
        apiKey: String
    ): Int? = withContext(Dispatchers.IO) {
        try {
            val escapedDest = destinationName.replace("\"", "\\\"")
            val body = """
                {
                  "origin": {"location": {"latLng": {"latitude": $originLat, "longitude": $originLng}}},
                  "destination": {"address": "$escapedDest"},
                  "travelMode": "DRIVE",
                  "routingPreference": "TRAFFIC_AWARE"
                }
            """.trimIndent()
            fetchEta(body, apiKey)
        } catch (e: InvalidApiKeyException) {
            throw e
        } catch (e: Exception) {
            null
        }
    }

    private fun fetchEta(jsonBody: String, apiKey: String): Int? {
        val request = Request.Builder()
            .url(routesUrl)
            .addHeader("X-Goog-Api-Key", apiKey)
            .addHeader("X-Goog-FieldMask", "routes.duration")
            .post(jsonBody.toRequestBody(jsonMediaType))
            .build()

        val response = client.newCall(request).execute()

        val body = response.body?.string()
        if (isInvalidApiKeyResponse(response.code, body)) throw InvalidApiKeyException()
        if (!response.isSuccessful || body == null) return null

        val json = JsonParser.parseString(body).asJsonObject

        val routes = json.getAsJsonArray("routes") ?: return null
        if (routes.size() == 0) return null

        // Duration is returned as a string like "2930s"
        val durationStr = routes[0].asJsonObject.get("duration")?.asString ?: return null
        val durationSeconds = durationStr.removeSuffix("s").toIntOrNull() ?: return null

        return (durationSeconds / 60.0).let { minutes ->
            if (durationSeconds % 60 >= 30) minutes.toInt() + 1 else minutes.toInt()
        }
    }
}
