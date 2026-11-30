dependencies {
    "testImplementation"("org.junit.jupiter:junit-jupiter:5.11.4")
    "testRuntimeOnly"("org.junit.platform:junit-platform-launcher:1.11.4")
    // Provided by Paper at runtime; plain unit tests need it spelled out.
    "testImplementation"("com.google.code.gson:gson:2.11.0")
}
tasks.withType<Test> { useJUnitPlatform() }
